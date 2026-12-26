import Foundation
import Testing
@testable import MoshiCore

struct W04OfflineCoreTests {
    private let queueScope = ConversationScope(pairingKey: "pair", hostID: "host", sessionID: "s", transcriptIdentity: "guest")
    private let key = DraftKey.sessionChat(sessionID: "s")
    private let file = URL.temporaryDirectory.appending(path: "W04-\(UUID())/drafts.json")

    @Test func draftRecoveryKeepsValidPairsAndPreservesOriginalBytes() async throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let record = DraftRecord(text: "  写到一半\n")
        let valid = try JSONEncoder().encode([key: record])
        let pairs = try #require(JSONSerialization.jsonObject(with: valid) as? [Any])
        let broken = try JSONSerialization.data(withJSONObject: [pairs[0], NSNull(), "bad key", pairs[1]] + pairs + [0])
        try broken.write(to: file)
        let recovered = try await DraftStore.openRecovering(fileURL: file)
        #expect(await recovered.record(for: key) == record)
        #expect(try Data(contentsOf: file.appendingPathExtension("corrupt")) == broken)
        let before = try Data(contentsOf: file)
        await recovered.setText(record.text, for: key)
        try await recovered.flush()
        #expect(try Data(contentsOf: file) == before)
        await recovered.setText("改过", for: key)
        try await recovered.flush()
        let reopened = try await DraftStore.openRecovering(fileURL: file)
        #expect(await reopened.record(for: key)?.text == "改过")
    }

    @Test func truncatedDraftCanBeReplacedButIOErrorsDoNotResetIt() async throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let damaged = Data("[{".utf8)
        try damaged.write(to: file)
        let store = try await DraftStore.openRecovering(fileURL: file)
        #expect(await store.record(for: key) == nil)
        #expect(try Data(contentsOf: file.appendingPathExtension("corrupt")) == damaged)
        await store.removeAll()
        await store.remove(key)
        try await store.flush()
        try FileManager.default.removeItem(at: file)
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: false)
        await #expect(throws: (any Error).self) { try await DraftStore.openRecovering(fileURL: file) }
    }

    @Test func draftExpirationDuringUsePrunesOnReadAndFlush() async throws {
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let store = try DraftStore(fileURL: file, debounceInterval: .seconds(60), maxAge: 0)
        await store.setText("expired", for: key)
        await store.setText("expired", for: .dailyChat(chatID: "old"))
        #expect(await store.record(for: key) == nil)
        try await store.flush()
        let records = try JSONDecoder().decode([DraftKey: DraftRecord].self, from: Data(contentsOf: file))
        #expect(records.isEmpty)
    }

    @Test func clearDuringDebounceCannotBeResurrectedByOldTimer() async throws {
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let store = try DraftStore(fileURL: file, debounceInterval: .milliseconds(30))
        for n in 0..<100 { await store.setText("v\(n)", for: key) }
        await store.removeAll()
        try await store.flush()
        await store.setText("final", for: key)
        try await Task.sleep(for: .milliseconds(10))
        await store.setText("final+", for: key)
        let timeout = ContinuousClock.now + .seconds(3)
        while ContinuousClock.now < timeout {
            let reopened = try DraftStore(fileURL: file)
            if await reopened.record(for: key)?.text == "final+" { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        Issue.record("The most recent edit was never persisted")
    }

    @Test func taskRetryRestoresExactlyOneOperationAndChecklist() throws {
        let checks = [TaskChecklist(id: "1", title: "done", done: true), TaskChecklist(id: "2", title: "open")]
        let draft = TaskCreationDraft(deviceID: "phone", title: "  离线任务\n", note: "  原文\n",
                                      stageID: "todo", priority: "high", repo: "/tmp/a b", completed: true,
                                      checklist: checks, sessionID: "tmux")
        var preferences = Preferences()
        preferences.pendingTaskCreation = draft
        let saved = try JSONEncoder().encode(preferences)
        let restored = try #require(JSONDecoder().decode(Preferences.self, from: saved).pendingTaskCreation)
        #expect(restored == draft)
        #expect(UUID(uuidString: restored.operationID) != nil)
        #expect(restored.input == draft.input)
        let expected: JSONValue = [
            "operationId": .string(draft.operationID), "task": [
                "title": "离线任务", "description": "  原文\n", "stage": "todo", "priority": "high",
                "repo": "/tmp/a b", "completed": true, "sessionId": "tmux",
                "checklist": [["id": "1", "title": "done", "done": true], ["id": "2", "title": "open", "done": false]]
            ]
        ]
        #expect(restored.input == expected)
        let other = TaskCreationDraft(deviceID: "phone", title: draft.title, note: "", stageID: "todo", priority: "low",
                                      repo: "", completed: false, checklist: [], sessionID: "")
        #expect(other.operationID != restored.operationID)
        #expect(other.input["task"]["checklist"] == .array([]))
        #expect(other.input["task"]["completed"] == .bool(false))
    }

    @Test func restoredPendingSendRejectsStaleEchoAndKeepsReadBudget() throws {
        let old = AgentTranscriptEntry(["id": "old", "kind": "user", "text": "ping"])
        var pending = PendingAgentSend(text: "ping", before: [old])
        pending.unconfirmed = true
        for _ in 1..<PendingAgentSend.unconfirmedReads { #expect(pending.check([old]) == .waiting) }
        let data = try JSONEncoder().encode(pending)
        var restored = try JSONDecoder().decode(PendingAgentSend.self, from: data)
        #expect(restored == pending)
        #expect(restored.check([old]) == .handBack)
        #expect(restored.check([AgentTranscriptEntry(["id": "new", "kind": "user", "text": "ping"])]) == .arrived)
        let invalid = AgentTranscriptEntry(["id": "x", "kind": "user", "text": "ping[moshi:0123456789aX]"])
        var fresh = PendingAgentSend(text: "ping", before: [])
        #expect(fresh.check([invalid]) == .waiting)
    }

    @Test func queueReplayUsesIDsAndLateReceiptsCannotMoveTheTurn() throws {
        var queue = AgentMessageQueue(macFingerprint: "mac")
        queue.enqueue(" \n", in: queueScope)
        queue.enqueue("same", in: queueScope)
        queue.enqueue("same", in: queueScope)
        #expect(queue.messages.count == 2)
        let first = queue.messages[0], second = queue.messages[1]
        queue.messages.append(first)
        queue = try JSONDecoder().decode(AgentMessageQueue.self, from: JSONEncoder().encode(queue))
        #expect(queue.messages == [first, second])
        queue.delivered(first.id, atSequence: 50)
        queue.failed(first.id, reason: "late")
        queue.retry(first.id)
        queue.markSteer(id: first.id)
        queue.promoteToNext(id: first.id)
        queue.delivered(first.id, atSequence: 51)
        #expect(queue.next(state: "idle", sequence: 50, in: queueScope) == nil)
        #expect(queue.next(state: "idle", sequence: 51, in: queueScope) == second)
        queue.failed(second.id, reason: "uncertain")
        let restored = try JSONDecoder().decode(AgentMessageQueue.self, from: JSONEncoder().encode(queue))
        #expect(restored.next(state: "idle", sequence: 52, in: queueScope) == nil)
        #expect(restored.messages.first?.transcriptIdentity == "guest")
    }

    @Test func conflictingMessageIDsRequireReviewWithoutLosingEitherText() throws {
        var queue = AgentMessageQueue(macFingerprint: "mac")
        queue.messages = [QueuedAgentMessage(id: "same", text: "first"), QueuedAgentMessage(id: "same", text: "second")]
        let restored = try JSONDecoder().decode(AgentMessageQueue.self, from: JSONEncoder().encode(queue))
        #expect(restored.messages.map(\.text) == ["first", "second"])
        #expect(Set(restored.messages.map(\.id)).count == 2)
        #expect(restored.messages.allSatisfy { $0.failure != nil })
        #expect(restored.next(state: "idle", sequence: 2, in: queueScope) == nil)
    }

    @Test func archivesIgnoreEmptyIDsAndAvoidRewritingUnchangedData() throws {
        let name = "W04.\(UUID())", key = "moshi.archivedSessionIDs.v1"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        defaults.set(["z", "", "a", "z"], forKey: key)
        #expect(SessionArchiveStore.setArchived(true, sessionID: "", defaults: defaults) == ["z", "a"])
        #expect(SessionArchiveStore.setArchived(true, sessionID: "a", defaults: defaults) == ["z", "a"])
        #expect(defaults.stringArray(forKey: key) == ["z", "", "a", "z"])
        SessionArchiveStore.setArchived(false, sessionID: "z", defaults: defaults)
        SessionArchiveStore.setArchived(false, sessionID: "a", defaults: defaults)
        #expect(defaults.object(forKey: key) == nil)
    }

    @Test func snippetCacheHandlesExternalWritesAndPartiallyInvalidLegacyData() throws {
        let name = "W04.\(UUID())", key = "moshi.promptSnippets.v1"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let legacy = Data(#"[{},{"id":"a","trigger":" /go ","body":"keep","title":"Go"},null]"#.utf8)
        defaults.set(legacy, forKey: key)
        let item = PromptSnippet(id: "a", trigger: "go", title: "Go", body: "keep")
        #expect(PromptSnippetStore.loadCustom(from: defaults) == [item])
        PromptSnippetStore.saveCustom([item, item], to: defaults)
        #expect(defaults.data(forKey: key) == legacy)
        defaults.set(Data("broken".utf8), forKey: key)
        #expect(PromptSnippetStore.allSnippets(defaults: defaults) == PromptSnippetStore.builtIns)
        PromptSnippetStore.saveCustom([item], to: defaults)
        #expect(PromptSnippetStore.loadCustom(from: defaults) == [item])
        PromptSnippetStore.saveCustom([], to: defaults)
        #expect(defaults.data(forKey: key) == nil)
        #expect(!ClipboardContextDetector.shouldOfferFold(text: ""))
        #expect(ComposerContextAttachment(kind: .file, title: "missing").formattedPromptBlock().isEmpty)
    }
}
