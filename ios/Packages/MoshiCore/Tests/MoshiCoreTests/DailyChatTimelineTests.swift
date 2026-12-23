import Foundation
import Testing
@testable import MoshiCore

struct DailyChatTimelineTests {
    @Test func retainsOmittedImagesForCurrentEventsAndHistoryAndPrunesRemovedEvents() throws {
        let image = DailyChatImage(name: "first.png", mimeType: "image/png", data: "AAAA")
        let replacement = DailyChatImage(name: "second.png", mimeType: "image/png", data: "AAAB")
        var timeline = DailyChatTimeline()
        timeline.update(try page(["z-history", "b-kept", "c-replaced", "e-deleted"], version: 1,
                                 images: ["z-history": [image], "b-kept": [image], "c-replaced": [image], "e-deleted": [image]]))
        #expect(timeline.cachedImageEventIDs == ["b-kept", "c-replaced", "e-deleted", "z-history"])
        timeline.update(try page(["b-kept", "c-replaced", "a-new"], version: 2,
                                 images: ["c-replaced": [replacement], "a-new": [image], "unrelated": [image]]))
        #expect(timeline.events.map(\.id) == ["z-history", "b-kept", "c-replaced", "a-new"])
        #expect(timeline.images == ["z-history": [image], "b-kept": [image], "c-replaced": [replacement], "a-new": [image]])
        #expect(timeline.cachedImageEventIDs == ["a-new", "b-kept", "c-replaced", "z-history"])

        timeline.update(try page(["b-kept", "c-replaced", "a-new"], version: 3))
        #expect(timeline.cachedImageEventIDs == ["a-new", "b-kept", "c-replaced", "z-history"])
        timeline.update(try page(["new-window"], version: 4))
        #expect(timeline.cachedImageEventIDs.isEmpty)
    }

    @Test func unchangedPollDecodesWithoutSnapshotAndFullPageRemainsCompatible() throws {
        let decoder = JSONDecoder()
        let unchanged = Data(#"{"unchanged":true,"chatId":"example","snapshotVersion":3,"lastReplySeq":2,"snapshot":"unused"}"#.utf8)
        #expect(try decoder.decode(DailyChatPollResponse.self, from: unchanged) ==
                .unchanged(chatId: "example", snapshotVersion: 3, lastReplySeq: 2))
        let updated = try page(["event"], version: 4)
        let data = try JSONEncoder().encode(updated)
        #expect(try decoder.decode(DailyChatPollResponse.self, from: data) == .updated(updated))
        #expect(throws: DecodingError.self) {
            try decoder.decode(DailyChatPollResponse.self, from: Data(#"{"unchanged":true,"chatId":"example"}"#.utf8))
        }
    }

    @Test func mergesOverlappingPagesWithoutLosingLiveUpdates() throws {
        var timeline = DailyChatTimeline()
        timeline.update(try page(["b", "c"], version: 2, cursor: "t:earlier"))
        #expect(!timeline.prepend(try page(["a"], version: 3), cursor: "t:earlier"))
        #expect(timeline.prepend(try page(["a", "b"], version: 2), cursor: "t:earlier"))
        #expect(timeline.events.map(\.id) == ["a", "b", "c"])
        timeline.update(try page(["c", "d"], version: 3, cursor: "t:afterB"))
        #expect(timeline.events.map(\.id) == ["a", "b", "c", "d"])
        #expect(timeline.earlierCursor == nil)
        timeline.update(try page(["c"], version: 2))
        #expect(timeline.events.map(\.id) == ["a", "b", "c", "d"])
    }

    @Test func reanchorsAfterMissingAnEntireLatestPage() throws {
        var timeline = DailyChatTimeline()
        timeline.update(try page(["a", "b"], version: 2, cursor: "t:earlier"))
        timeline.update(try page(["d", "e"], version: 3, cursor: "t:gap"))
        #expect(timeline.earlierCursor == "t:gap")
        #expect(timeline.prepend(try page(["b", "c", "d"], version: 3, cursor: "t:resume"), cursor: "t:gap"))
        #expect(timeline.events.map(\.id) == ["b", "c", "d", "e"])
    }

    @Test func groupsConsecutiveWorkAndPreservesFeedOrder() {
        let firstUser = event("user-1", kind: "user")
        let thought = event("thinking-1", kind: "thinking")
        let tool = event("tool-1", kind: "tool")
        let result = event("result-1", kind: "result")
        let assistant = event("assistant-1", kind: "assistant")
        let nextTool = event("tool-2", kind: "tool")
        let notice = event("notice-1", kind: "unrecognized")
        let nextThought = event("thinking-2", kind: "thinking")
        let nextUser = event("user-2", kind: "user")
        let trailingResult = event("result-2", kind: "result")

        let blocks = DailyChatFeedBlock.group([
            firstUser, thought, tool, result, assistant, nextTool, notice, nextThought, nextUser, trailingResult,
        ])
        #expect(blocks == [
            .user(firstUser),
            .workGroup(id: "work-thinking-1", events: [thought, tool, result]),
            .assistant(assistant),
            .workGroup(id: "work-tool-2", events: [nextTool]),
            .notice(notice),
            .workGroup(id: "work-thinking-2", events: [nextThought]),
            .user(nextUser),
            .workGroup(id: "work-result-2", events: [trailingResult]),
        ])
        #expect(blocks.map(\.id) == [
            "user-1", "work-thinking-1", "assistant-1", "work-tool-2", "notice-1",
            "work-thinking-2", "user-2", "work-result-2",
        ])
        #expect(DailyChatFeedBlock.group([]).isEmpty)
    }

    @Test func keepsWorkGroupIdentityAsNewEventsArrive() {
        let thought = event("thinking", kind: "thinking")
        let tool = event("tool", kind: "tool")
        let assistant = event("assistant", kind: "assistant")

        let initial = DailyChatFeedBlock.group([thought])
        let updated = DailyChatFeedBlock.group([thought, tool, assistant])
        #expect(initial.map(\.id) == ["work-thinking"])
        #expect(updated.map(\.id) == ["work-thinking", "assistant"])
        #expect(updated.first == .workGroup(id: "work-thinking", events: [thought, tool]))
    }

    @Test func derivesProviderAndShortModelFromBindingOrDriver() throws {
        let bound = try summary(driver: "api", binding: ["provider": "OpenAI", "model": "gpt-6.2-sol"])
        #expect(bound.providerKey == "openai")
        #expect(bound.shortModelLabel == "6.2 Sol")

        let providerDefault = try summary(driver: "api", binding: ["provider": "Gemini"])
        #expect(providerDefault.providerKey == "gemini")
        #expect(providerDefault.shortModelLabel == providerDefault.modelLabel)
        #expect(providerDefault.shortModelLabel == "Gemini")

        let driverDefault = try summary(driver: "Codex", binding: [:])
        #expect(driverDefault.providerKey == "codex")
        #expect(driverDefault.shortModelLabel == driverDefault.modelLabel)
        #expect(driverDefault.shortModelLabel == "Codex")
    }

    private func event(_ id: String, kind: String) -> DailyChatEvent {
        DailyChatEvent(id: id, kind: kind, text: id, name: nil, callID: nil, model: nil, failed: nil, turnActivity: nil)
    }

    private func summary(driver: String, binding: JSONValue) throws -> DailyChatSummary {
        let value: JSONValue = [
            "id": "example", "title": "Example", "driver": .string(driver), "binding": binding,
            "status": "idle", "pinned": false, "updatedAt": "2026-01-01T00:00:00Z", "lastReplySeq": 0,
            "unread": false, "hasPendingPrompt": false,
        ]
        return try JSONDecoder().decode(DailyChatSummary.self, from: JSONEncoder().encode(value))
    }

    private func page(_ ids: [String], version: Int, cursor: String? = nil, images: [String: [DailyChatImage]]? = nil) throws -> DailyChatPage {
        let snapshot = DailyChatPage.Snapshot(agent: "codex", model: nil, status: "idle", reason: nil, cannotSend: nil,
                                              events: ids.map { event($0, kind: "assistant") }, prompt: nil)
        return DailyChatPage(chatId: "example", snapshotVersion: version, snapshot: snapshot, earlierCursor: cursor,
                             recoveryTurnId: nil, activeTurnId: nil, lastReplySeq: nil, workingDirectory: nil, imagesByEvent: images)
    }
}
