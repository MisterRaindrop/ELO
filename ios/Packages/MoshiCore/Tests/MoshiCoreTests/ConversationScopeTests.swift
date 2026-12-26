import Foundation
import Testing
@testable import MoshiCore

struct ConversationScopeTests {
    private let target = ConversationScope(pairingKey: "mac", hostID: "host", sessionID: "s", transcriptIdentity: "A")
    private var others: [ConversationScope] {
        [
            ConversationScope(pairingKey: "mac2", hostID: "host", sessionID: "s", transcriptIdentity: "A"),
            ConversationScope(pairingKey: "mac", hostID: "host2", sessionID: "s", transcriptIdentity: "A"),
            ConversationScope(pairingKey: "mac", hostID: "host", sessionID: "other", transcriptIdentity: "A"),
            ConversationScope(pairingKey: "mac", hostID: "host", sessionID: "s", transcriptIdentity: "B"),
            target.session
        ]
    }

    @Test func queueRequiresOriginalTranscriptAfterRelaunch() throws {
        var queue = AgentMessageQueue(macFingerprint: "fingerprint")
        queue.enqueue("screenshot", in: target)
        queue.enqueue("unresolved", in: target.session)
        #expect(queue.messages.count == 1)
        let saved = try JSONEncoder().encode(queue)
        let copy = try JSONDecoder().decode(AgentMessageQueue.self, from: saved)
        #expect(copy.next(state: "idle", sequence: 6, in: target)?.text == "screenshot")
        for other in others {
            #expect(copy.next(state: "idle", sequence: 1, in: other) == nil)
        }
    }

    @Test func legacyQueueCannotBeRetargetedByRetryOrSteer() throws {
        let json = #"{"macFingerprint":"mac","messages":[{"id":"1","text":"old","createdAt":0}]}"#
        var queue = try JSONDecoder().decode(AgentMessageQueue.self, from: Data(json.utf8))
        queue.retry("1")
        queue.markSteer(id: "1")
        #expect(queue.next(state: "idle", sequence: 8, in: target) == nil)
        #expect(queue.remove("1")?.text == "old")
    }

    @Test func draftAndShareImportAreScopedAtomicAndIdempotent() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appending(path: "drafts.json")
        let store = try DraftStore(fileURL: url)
        let key = DraftKey.scoped(.daily, target)
        let legacy = DraftKey.dailyChat(chatID: "new")
        let image = DailyChatImage(name: "image.jpg", mimeType: "image/jpeg", data: "aGVsbG8=")
        await store.setText("old", for: legacy)
        await store.setText("first", for: key)
        for _ in 0...1 { try await store.importShare(id: "share", text: "link", images: [image], for: key) }
        let restored = try DraftStore(fileURL: url)
        let saved = await restored.record(for: key)
        #expect(saved?.text == "first\n\nlink")
        #expect(saved?.images == [image])
        #expect(await restored.record(for: legacy)?.text == "old")
        for other in others {
            #expect(await restored.record(for: .scoped(.daily, other)) == nil)
        }
        #expect(await restored.record(for: .scoped(.terminal, target)) == nil)
        await #expect(throws: MacError.self) {
            try await restored.importShare(id: "large", text: "large", images: Array(repeating: image, count: 8), for: key)
        }
        #expect(await restored.record(for: key) == saved)
    }

    @Test func imageOnlyImportSurvivesRecoveryAndWriteFailureRollsBack() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appending(path: "drafts.json")
        let key = DraftKey.scoped(.daily, target)
        let store = try DraftStore(fileURL: url)
        let image = DailyChatImage(name: "i", mimeType: "image/jpeg", data: "YWJj")
        try Data([0]).write(to: root)
        await #expect(throws: (any Error).self) {
            try await store.importShare(id: "s", text: "", images: [image], for: key)
        }
        #expect(await store.record(for: key) == nil)
        try FileManager.default.removeItem(at: root)
        try await store.importShare(id: "s", text: "", images: [image], for: key)
        let reopened = try await DraftStore.openRecovering(fileURL: url)
        #expect(await reopened.record(for: key)?.images == [image])
    }

    @Test func onlyIdenticalRetriesReuseBothOperationIDs() {
        let payload: [String: JSONValue] = ["text": "first", "binding": ["model": "small"]]
        let first = DailyChatSubmission(scope: target, revision: 3, payload: payload, retry: nil)
        let retry = DailyChatSubmission(scope: target, revision: 3, payload: payload, retry: first)
        #expect(first.request == retry.request)
        #expect(first.draftID != nil)
        #expect(first.canClear(scope: target, revision: 3, payload: payload, echoedMessageID: nil))
        #expect(!first.canClear(scope: target, revision: 3, payload: payload, echoedMessageID: "wrong"))
        let changed: [[String: JSONValue]] = [["text": "new"], ["text": "first", "binding": ["model": "large"]],
                                             ["text": "first", "images": [["data": "abc"]]]]
        for input in changed {
            let edit = DailyChatSubmission(scope: target, revision: 4, payload: input, retry: retry)
            #expect(edit.messageID != first.messageID && edit.draftID != first.draftID)
            #expect(!first.canClear(scope: target, revision: 3, payload: input, echoedMessageID: first.messageID))
        }
        #expect(!first.canClear(scope: target, revision: 5, payload: payload, echoedMessageID: first.messageID))
        #expect(!first.canClear(scope: others[0], revision: 3, payload: payload, echoedMessageID: nil))
    }
}

extension ConversationScopeTests {
    @Test func samplingChangesPreserveStorageButCannotAuthorizeDelivery() async throws {
        func scope(_ checksum: String, agent: String = "stable") -> ConversationScope {
            ConversationScope(pairingKey: "mac", hostID: "云:a", sessionID: "s", transcriptIdentity: checksum, agentSessionID: agent)
        }
        let old = scope("sample0")
        let fresh = scope("sample0+65536")
        let other = scope("sample0+65536", agent: "restarted")
        #expect(old != fresh)
        #expect(old.storageKey == fresh.storageKey)
        #expect(fresh.storageKey != other.storageKey)
        #expect(!fresh.persistenceScope.isAgent)
        var queue = AgentMessageQueue(macFingerprint: "mac")
        queue.enqueue("never replay", in: old)
        #expect(queue.next(state: "idle", sequence: 1, in: fresh) == nil)

        let legacy = ConversationScope(pairingKey: "mac", hostID: "云:a", sessionID: "s", transcriptIdentity: "sample0")
        #expect(fresh.matchesLegacyStorageKey(legacy.storageKey))
        #expect(!fresh.matchesLegacyStorageKey(target.storageKey))
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appending(path: "drafts.json")
        let drafts = try DraftStore(fileURL: url)
        await drafts.setText("chat", for: .scoped(.chat, old))
        await drafts.setText("shell", for: .scoped(.terminal, old))
        await drafts.setText("check manually", for: .scoped(.chat, legacy))
        await drafts.setText("other host", for: .scoped(.chat, target))
        try await drafts.flush()
        let reopened = try DraftStore(fileURL: url)
        #expect(await reopened.record(for: .scoped(.chat, fresh))?.text == "chat")
        #expect(await reopened.record(for: .scoped(.terminal, fresh))?.text == "shell")
        #expect(await reopened.record(for: .scoped(.chat, other)) == nil)
        #expect(await reopened.legacyKeys(for: .scoped(.chat, fresh)) == [.scoped(.chat, legacy)])
        #expect(await reopened.legacyKeys(for: .scoped(.terminal, fresh)).isEmpty)
    }

    @Test func agentIDSurvivesForwardDeltasButNeverLeaksAcrossReset() throws {
        var transcript = AgentTranscript()
        try transcript.apply(["available": true, "identity": "a", "agentSessionID": "original", "cursor": "1"])
        let delta = try #require(transcript.prepareForward(["available": true, "identity": "a", "cursor": "2"],
                                                          preservingHistory: false))
        try transcript.applyForward(delta)
        #expect(transcript.agentSessionID == "original")
        try transcript.apply(["available": true, "identity": "b", "reset": true, "cursor": "3"])
        #expect(transcript.agentSessionID == nil)
    }
}

extension ConversationScopeTests {
    @Test func aPausedDraftTransferCannotBeRetriedAsDeliveryAfterRestart() throws {
        var queue = AgentMessageQueue(macFingerprint: "mac")
        queue.enqueue("recover", in: target)
        let id = try #require(queue.messages.first?.id)
        queue.beginDraftTransfer(id)
        var copy = try JSONDecoder().decode(AgentMessageQueue.self, from: JSONEncoder().encode(queue))
        copy.retry(id)
        let edited = copy.edit(id: id, text: "other")
        #expect(!edited)
        #expect(copy.next(state: "idle", sequence: 1, in: target) == nil)
        #expect(copy.messages.first?.failure != nil)
    }
}
