import Foundation
import Testing
@testable import MoshiCore

struct AgentMessageQueueTests {
    @Test func deliversOnlyWhenIdleAndOnePerTurn() {
        var queue = AgentMessageQueue(macFingerprint: "mac")
        queue.enqueue("first"); queue.enqueue("second")
        #expect(queue.next(state: "working", sequence: 4) == nil)
        #expect(queue.next(state: "waiting", sequence: 4) == nil)
        let first = queue.next(state: "idle", sequence: 4)
        #expect(first?.text == "first")
        queue.delivered(first!.id, atSequence: 4)
        // Still idle at the same sequence: the Agent has not taken the first message yet.
        #expect(queue.next(state: "idle", sequence: 4) == nil)
        #expect(queue.next(state: "working", sequence: 5) == nil)
        #expect(queue.next(state: "idle", sequence: 7)?.text == "second")
        // A restarted Mac counter is movement, not a reason to stall forever.
        #expect(queue.next(state: "idle", sequence: 1)?.text == "second")
    }
    @Test func failureStopsTheQueueUntilRetriedOrRemoved() {
        var queue = AgentMessageQueue(macFingerprint: "mac")
        queue.enqueue("a"); queue.enqueue("b")
        let head = queue.messages[0]
        queue.failed(head.id, reason: "未确认")
        #expect(queue.next(state: "idle", sequence: 1) == nil)
        queue.retry(head.id)
        #expect(queue.next(state: "idle", sequence: 1)?.text == "a")
        queue.failed(head.id, reason: "未确认")
        #expect(queue.remove(head.id)?.text == "a")
        #expect(queue.next(state: "idle", sequence: 1)?.text == "b")
    }
    @Test func queuesSurviveRelaunchInPreferences() throws {
        var preferences = Preferences()
        var queue = AgentMessageQueue(macFingerprint: "mac"); queue.enqueue("持久化")
        preferences.agentMessageQueues = ["s": queue]
        let decoded = try JSONDecoder().decode(Preferences.self, from: JSONEncoder().encode(preferences))
        #expect(decoded.agentMessageQueues?["s"]?.messages.map(\.text) == ["持久化"])
        var legacy = try JSONSerialization.jsonObject(with: JSONEncoder().encode(preferences)) as! [String: Any]
        legacy.removeValue(forKey: "agentMessageQueues")
        let old = try JSONDecoder().decode(Preferences.self, from: JSONSerialization.data(withJSONObject: legacy))
        #expect(old.agentMessageQueues == nil)
    }
}
