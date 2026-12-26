import Foundation
import Testing
@testable import MoshiCore

struct AgentMessageQueueTests {
    private let queueScope = ConversationScope(pairingKey: "pair", hostID: "host", sessionID: "s", transcriptIdentity: "guest")
    @Test func deliversOnlyWhenIdleAndOnePerTurn() {
        var queue = AgentMessageQueue(macFingerprint: "mac")
        queue.enqueue("first", in: queueScope); queue.enqueue("second", in: queueScope)
        #expect(queue.next(state: "working", sequence: 4, in: queueScope) == nil)
        #expect(queue.next(state: "waiting", sequence: 4, in: queueScope) == nil)
        let first = queue.next(state: "idle", sequence: 4, in: queueScope)
        #expect(first?.text == "first")
        queue.delivered(first!.id, atSequence: 4)
        // Still idle at the same sequence: the Agent has not taken the first message yet.
        #expect(queue.next(state: "idle", sequence: 4, in: queueScope) == nil)
        #expect(queue.next(state: "working", sequence: 5, in: queueScope) == nil)
        #expect(queue.next(state: "idle", sequence: 7, in: queueScope)?.text == "second")
        // A rollback cannot prove a fresh idle turn.
        #expect(queue.next(state: "idle", sequence: 1, in: queueScope) == nil)
    }
    @Test func failureStopsTheQueueUntilRetriedOrRemoved() {
        var queue = AgentMessageQueue(macFingerprint: "mac")
        queue.enqueue("a", in: queueScope); queue.enqueue("b", in: queueScope)
        let head = queue.messages[0]
        queue.failed(head.id, reason: "未确认")
        #expect(queue.next(state: "idle", sequence: 1, in: queueScope) == nil)
        queue.retry(head.id)
        #expect(queue.next(state: "idle", sequence: 1, in: queueScope)?.text == "a")
        queue.failed(head.id, reason: "未确认")
        #expect(queue.remove(head.id)?.text == "a")
        #expect(queue.next(state: "idle", sequence: 1, in: queueScope)?.text == "b")
    }
    @Test func queuesSurviveRelaunchInPreferences() throws {
        var preferences = Preferences()
        var queue = AgentMessageQueue(macFingerprint: "mac"); queue.enqueue("持久化", in: queueScope)
        preferences.agentMessageQueues = ["s": queue]
        let decoded = try JSONDecoder().decode(Preferences.self, from: JSONEncoder().encode(preferences))
        #expect(decoded.agentMessageQueues?["s"]?.messages.map(\.text) == ["持久化"])
        var legacy = try JSONSerialization.jsonObject(with: JSONEncoder().encode(preferences)) as! [String: Any]
        legacy.removeValue(forKey: "agentMessageQueues")
        let old = try JSONDecoder().decode(Preferences.self, from: JSONSerialization.data(withJSONObject: legacy))
        #expect(old.agentMessageQueues == nil)
    }
}
