import Foundation
import MoshiCore
import Observation
import Synchronization
import XCTest
@testable import Moshi

@MainActor final class ScrollIsolationTests: XCTestCase {
    private final class ObservationCounter: Sendable {
        private let count = Mutex(0)
        var value: Int { count.withLock { $0 } }
        func increment() { count.withLock { $0 += 1 } }
    }

    func testTransportOnlyPagesDoNotInvalidateObservedTranscript() async throws {
        let model = AgentSessionModel()
        let reply: JSONValue = ["id": "a1", "kind": "assistant", "text": "Choose a mode:\n1. Inspect\n2. Apply", "model": "gpt-test"]
        try await model.applyTranscriptPage(page(cursor: "1", sequence: 1, events: [reply]))
        let revision = model.transcriptEntriesRevision
        let entries = model.transcript.entries
        let invalidations = ObservationCounter()
        observeTranscript(model, invalidations: invalidations)

        for sequence in 2...38 {
            let hasMore = sequence.isMultiple(of: 2)
            try await model.applyTranscriptPage(page(cursor: String(sequence), sequence: sequence, hasMore: hasMore, events: [reply]))
            XCTAssertEqual(model.transcript.cursor, String(sequence))
            XCTAssertEqual(model.transcript.sequence, sequence)
            XCTAssertEqual(model.transcript.hasMore, hasMore)
        }

        XCTAssertEqual(invalidations.value, 0)
        XCTAssertEqual(model.transcript.entries, entries)
        XCTAssertEqual(model.transcriptEntriesRevision, revision)
        XCTAssertEqual(model.transcriptModel, "gpt-test")
        XCTAssertNotNil(model.cachedChoicePrompt)
    }

    func testStateAndEntryChangesEachInvalidateObservedTranscript() async throws {
        let model = AgentSessionModel()
        try await model.applyTranscriptPage(page(cursor: "1", sequence: 1))
        let revision = model.transcriptEntriesRevision
        let stateInvalidations = ObservationCounter()
        let entryInvalidations = ObservationCounter()
        withObservationTracking {
            _ = model.transcriptState
        } onChange: {
            stateInvalidations.increment()
        }
        withObservationTracking {
            _ = model.transcriptEntriesRevision
        } onChange: {
            entryInvalidations.increment()
        }
        let transcriptInvalidations = ObservationCounter()
        observeTranscript(model, invalidations: transcriptInvalidations)

        try await model.applyTranscriptPage(page(cursor: "2", sequence: 2, state: "working"))
        XCTAssertEqual(stateInvalidations.value, 1)
        XCTAssertEqual(entryInvalidations.value, 0)
        XCTAssertEqual(transcriptInvalidations.value, 1)
        XCTAssertEqual(model.transcriptState, "working")
        XCTAssertEqual(model.transcriptEntriesRevision, revision)

        observeTranscript(model, invalidations: transcriptInvalidations)
        let reply: JSONValue = ["id": "a1", "kind": "assistant", "text": "Checking"]
        try await model.applyTranscriptPage(page(cursor: "3", sequence: 3, state: "working", events: [reply]))
        XCTAssertEqual(entryInvalidations.value, 1)
        XCTAssertEqual(transcriptInvalidations.value, 2)
        XCTAssertEqual(model.transcriptEntriesRevision, revision + 1)
        XCTAssertEqual(model.transcript.entries.map(\.text), ["Checking"])
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["a1"])
    }

    func testMatchingLivePageDoesNotRepublishCachedPreviewEntries() async throws {
        let model = AgentSessionModel()
        let reply: JSONValue = ["id": "a1", "kind": "assistant", "text": "Choose a mode:\n1. Inspect\n2. Apply"]
        model.hydratePreview(.init(identity: "session", entries: [AgentTranscriptEntry(reply)]))
        XCTAssertTrue(model.showingCachedPreview)
        XCTAssertNil(model.cachedChoicePrompt)
        let revision = model.transcriptEntriesRevision
        let entryInvalidations = ObservationCounter()
        let promptInvalidations = ObservationCounter()
        withObservationTracking {
            _ = (model.transcript, model.cachedBlocks, model.cachedJumpAnchors)
        } onChange: {
            entryInvalidations.increment()
        }
        withObservationTracking {
            _ = model.cachedChoicePrompt
        } onChange: {
            promptInvalidations.increment()
        }

        try await model.applyTranscriptPage(page(cursor: "1", sequence: 1, state: "unknown", agent: "", events: [reply]))

        XCTAssertEqual(entryInvalidations.value, 0)
        XCTAssertEqual(promptInvalidations.value, 1)
        XCTAssertEqual(model.transcriptEntriesRevision, revision)
        XCTAssertFalse(model.showingCachedPreview)
        XCTAssertNotNil(model.cachedChoicePrompt)
    }

    func testDailyChatReusesGroupingForIdenticalEventsAndRunningChanges() throws {
        let cache = DailyChatPresentationCache()
        let events = [try event(id: "tool", kind: "tool", text: "Read")]
        cache.update(events: events, running: false)
        let blocks = cache.blocks
        let revision = cache.eventsRevision
        let groupingInvalidations = ObservationCounter()
        let activeInvalidations = ObservationCounter()
        withObservationTracking {
            _ = (cache.blocks, cache.eventsRevision)
        } onChange: {
            groupingInvalidations.increment()
        }
        withObservationTracking {
            _ = cache.activeBlockID
        } onChange: {
            activeInvalidations.increment()
        }

        let identicalEvents = [try event(id: "tool", kind: "tool", text: "Read")]
        cache.update(events: identicalEvents, running: false)
        XCTAssertEqual(activeInvalidations.value, 0)
        cache.update(events: identicalEvents, running: true)
        XCTAssertEqual(cache.activeBlockID, "process:tool")
        XCTAssertEqual(activeInvalidations.value, 1)
        cache.update(events: identicalEvents, running: false)
        XCTAssertNil(cache.activeBlockID)
        XCTAssertEqual(cache.eventsRevision, revision)
        XCTAssertEqual(groupingInvalidations.value, 0)
        let cachedBlocks = cache.blocks
        XCTAssertTrue(blocks.withUnsafeBufferPointer { original in
            cachedBlocks.withUnsafeBufferPointer { original.baseAddress == $0.baseAddress }
        })
    }

    func testDailyChatRegroupsContentEditsAndUpdatesTheTrailingWorkGroup() throws {
        let cache = DailyChatPresentationCache()
        let initial = try event(id: "tool", kind: "tool", text: "Reading")
        cache.update(events: [initial], running: true)
        XCTAssertEqual(cache.eventsRevision, 1)
        XCTAssertEqual(cache.activeBlockID, "process:tool")

        let updated = try event(id: initial.id, kind: initial.kind, text: "Read finished")
        cache.update(events: [updated], running: true)
        XCTAssertEqual(cache.blocks, ChatRowsEngine.projectChatRows(events: [ChatRowEvent(updated)]))
        XCTAssertEqual(cache.eventsRevision, 2)
        XCTAssertEqual(cache.activeBlockID, "process:tool")

        let reply = try event(id: "reply", kind: "assistant", text: "Done")
        cache.update(events: [updated, reply], running: true)
        XCTAssertEqual(cache.blocks.last, .message(ChatRowEvent(reply)))
        XCTAssertEqual(cache.eventsRevision, 3)
        XCTAssertNil(cache.activeBlockID)

        cache.update(events: [], running: true)
        XCTAssertTrue(cache.blocks.isEmpty)
        XCTAssertEqual(cache.eventsRevision, 4)
        XCTAssertNil(cache.activeBlockID)
    }

    private func observeTranscript(_ model: AgentSessionModel, invalidations: ObservationCounter) {
        withObservationTracking {
            _ = (model.transcript, model.transcriptState, model.transcriptAgent, model.transcriptModel,
                 model.transcriptIdentity, model.transcriptTruncated, model.showingCachedPreview,
                 model.transcriptEntriesRevision, model.cachedBlocks, model.cachedJumpAnchors, model.cachedChoicePrompt,
                 model.cachedAnchorIndexByID, model.cachedBlockIndexByID, model.cachedAnchorInsertionIndexByBlockID,
                 model.waiting, model.answerableApproval, model.error)
        } onChange: {
            invalidations.increment()
        }
    }

    private func page(cursor: String, sequence: Int, hasMore: Bool = false, state: String = "idle",
                      agent: String = "codex", events: [JSONValue] = []) -> JSONValue {
        ["available": true, "identity": "session", "cursor": .string(cursor), "sequence": .number(Double(sequence)),
         "hasMore": .bool(hasMore), "state": .string(state), "agent": .string(agent), "events": .array(events)]
    }

    private func event(id: String, kind: String, text: String) throws -> DailyChatEvent {
        let value: JSONValue = ["id": .string(id), "kind": .string(kind), "text": .string(text)]
        return try JSONDecoder().decode(DailyChatEvent.self, from: JSONEncoder().encode(value))
    }
}
