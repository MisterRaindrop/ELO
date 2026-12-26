import Foundation
import Testing
import MoshiCore

struct AgentMessageQueueSteerTests {
    private let queueScope = ConversationScope(pairingKey: "pair", hostID: "host", sessionID: "s", transcriptIdentity: "guest")
    @Test func steersOnNextIdleTurnAndKeepsTheOtherMessagesInOrder() {
        var queue = AgentMessageQueue(macFingerprint: "mac")
        for text in ["first", "second", "steer", "last"] { queue.enqueue(text, in: queueScope) }
        let id = queue.messages[2].id
        queue.lastSentSequence = 4

        queue.markSteer(id: id)
        #expect(queue.messages.map(\.text) == ["steer", "first", "second", "last"])
        #expect(queue.messages[0].priority == .steer)
        #expect(queue.next(state: "working", sequence: 5, in: queueScope) == nil)
        #expect(queue.next(state: "idle", sequence: 4, in: queueScope) == nil)
        #expect(queue.next(state: "idle", sequence: 5, in: queueScope)?.id == id)
        queue.delivered(id, atSequence: 5)
        #expect(queue.next(state: "idle", sequence: 5, in: queueScope) == nil)
        #expect(queue.next(state: "idle", sequence: 6, in: queueScope)?.text == "first")
    }

    @Test func promotionKeepsAnInFlightOrFailedHeadInPlace() {
        var queue = AgentMessageQueue(macFingerprint: "mac")
        for text in ["in flight", "second", "third", "steer"] { queue.enqueue(text, in: queueScope) }
        let inFlightID = queue.messages[0].id
        let steerID = queue.messages[3].id
        queue.markSteer(id: steerID, inFlightID: inFlightID)
        #expect(queue.messages.map(\.text) == ["in flight", "steer", "second", "third"])

        queue.failed(inFlightID, reason: "uncertain")
        let thirdID = queue.messages[3].id
        queue.promoteToNext(id: thirdID)
        #expect(queue.messages.map(\.text) == ["in flight", "third", "steer", "second"])
        #expect(queue.messages[1].priority == nil)
        #expect(queue.next(state: "idle", sequence: 1, in: queueScope) == nil)
        #expect(queue.remove(id: inFlightID)?.failure == "uncertain")
        #expect(queue.next(state: "idle", sequence: 1, in: queueScope)?.id == thirdID)
    }

    @Test func validEditPreservesIdentityAndPriorityAndClearsFailure() {
        var queue = AgentMessageQueue(macFingerprint: "mac")
        queue.enqueue("original", in: queueScope)
        let original = queue.messages[0]
        queue.markSteer(id: original.id)
        queue.failed(original.id, reason: "uncertain")
        let editedBlank = queue.edit(id: original.id, text: "\t\n")
        let editedSameText = queue.edit(id: original.id, text: original.text)
        let editedMissing = queue.edit(id: "missing", text: "new")
        #expect(!editedBlank)
        #expect(!editedSameText)
        #expect(!editedMissing)
        #expect(queue.messages[0].failure == "uncertain")

        let edited = queue.edit(id: original.id, text: " revised \n")
        #expect(edited)
        #expect(queue.messages[0].createdAt == original.createdAt)
        #expect(queue.messages[0].priority == .steer)
        #expect(queue.messages[0].failure == nil)
        #expect(queue.next(state: "idle", sequence: 2, in: queueScope)?.text == " revised \n")
        #expect(queue.remove(id: original.id)?.id == original.id)
        #expect(queue.remove(id: original.id) == nil)
    }

    @Test func oldQueuesDecodeAndSteerSurvivesACodableRoundTrip() throws {
        let legacy = Data("""
            {"macFingerprint":"mac","lastSentSequence":4,
             "messages":[{"id":"q1","text":"old","createdAt":0}]}
            """.utf8)
        var queue = try JSONDecoder().decode(AgentMessageQueue.self, from: legacy)
        #expect(queue.messages[0].priority == nil)
        #expect(queue.lastSentSequence == 4)
        queue.markSteer(id: "q1")
        let stored = try JSONEncoder().encode(queue)
        let decoded = try JSONDecoder().decode(AgentMessageQueue.self, from: stored)
        #expect(decoded == queue)
        #expect(decoded.messages[0].priority == .steer)
    }
}
