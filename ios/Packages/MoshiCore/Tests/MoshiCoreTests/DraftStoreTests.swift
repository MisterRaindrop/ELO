import Foundation
import Testing
import MoshiCore

struct DraftStoreTests {
    private func directory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appending(path: "Moshi-drafts-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    @Test func persistsSeparateDraftsAndClearsOnWhitespaceOrRemoval() async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appending(path: "nested/drafts.json")
        let store = try DraftStore(fileURL: file, debounceInterval: .seconds(60))
        let terminal = DraftKey.sessionTerminal(sessionID: "same")
        let chat = DraftKey.sessionChat(sessionID: "same")
        let daily = DraftKey.dailyChat(chatID: "same")
        let bot = DraftKey.botConversation(conversationID: "same")
        let drafts = [terminal: "  ls\n", chat: "会话", daily: "daily", bot: "bot"]

        await withTaskGroup(of: Void.self) { group in
            for (key, text) in drafts {
                group.addTask { await store.setText(text, for: key) }
            }
        }
        try await store.flush()
        let reopened = try DraftStore(fileURL: file)
        for (key, text) in drafts {
            let record = await reopened.record(for: key)
            #expect(record?.text == text)
            #expect(record == (await store.record(for: key)))
        }

        await reopened.setText(" \n\t", for: terminal)
        await reopened.remove(chat)
        try await reopened.flush()
        let remaining = try DraftStore(fileURL: file)
        #expect(await remaining.record(for: terminal) == nil)
        #expect(await remaining.record(for: chat) == nil)
        #expect(await remaining.record(for: daily)?.text == "daily")
        #expect(await remaining.record(for: bot)?.text == "bot")

        await remaining.removeAll()
        try await remaining.flush()
        let empty = try DraftStore(fileURL: file)
        #expect(await empty.record(for: daily) == nil)
        #expect(await empty.record(for: bot) == nil)
    }

    @Test func prunesExpiredAndBlankRecordsOnOpen() async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appending(path: "drafts.json")
        let stale = DraftKey.sessionChat(sessionID: "old")
        let blank = DraftKey.dailyChat(chatID: "blank")
        let fresh = DraftKey.botConversation(conversationID: "fresh")
        let stored = [stale: DraftRecord(text: "old", updatedAt: .now.addingTimeInterval(-120)),
                      blank: DraftRecord(text: "\u{3000}\n"), fresh: DraftRecord(text: "keep")]
        try JSONEncoder().encode(stored).write(to: file)

        let store = try DraftStore(fileURL: file, maxAge: 60)
        #expect(await store.record(for: stale) == nil)
        #expect(await store.record(for: blank) == nil)
        #expect(await store.record(for: fresh) == stored[fresh])
        let disk = try JSONDecoder().decode([DraftKey: DraftRecord].self, from: Data(contentsOf: file))
        #expect(Set(disk.keys) == [fresh])
    }

    @Test func debouncedSavePersistsTheLatestTextWithoutFlushing() async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appending(path: "drafts.json")
        let key = DraftKey.sessionChat(sessionID: "s")
        let store = try DraftStore(fileURL: file, debounceInterval: .milliseconds(30))
        for text in ["h", "he", "hello"] { await store.setText(text, for: key) }

        let deadline = ContinuousClock.now + .seconds(3)
        var persisted: DraftRecord?
        while ContinuousClock.now < deadline {
            let reopened = try DraftStore(fileURL: file)
            persisted = await reopened.record(for: key)
            if persisted?.text == "hello" { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(persisted?.text == "hello")
    }

    @Test func failedFlushKeepsChangesForRetry() async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let parent = root.appending(path: "draft-data")
        let file = parent.appending(path: "drafts.json")
        let key = DraftKey.dailyChat(chatID: "chat")
        let store = try DraftStore(fileURL: file, debounceInterval: .seconds(60))
        try Data("file in place of directory".utf8).write(to: parent)
        await store.setText("retry me", for: key)
        await #expect(throws: (any Error).self) { try await store.flush() }
        #expect(await store.record(for: key)?.text == "retry me")

        try FileManager.default.removeItem(at: parent)
        try await store.flush()
        let reopened = try DraftStore(fileURL: file)
        #expect(await reopened.record(for: key)?.text == "retry me")
    }

    @Test func invalidJSONIsPreservedOnOpen() throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appending(path: "drafts.json")
        let invalid = Data("invalid JSON".utf8)
        try invalid.write(to: file)
        #expect(throws: DecodingError.self) { try DraftStore(fileURL: file) }
        #expect(try Data(contentsOf: file) == invalid)
    }
}
