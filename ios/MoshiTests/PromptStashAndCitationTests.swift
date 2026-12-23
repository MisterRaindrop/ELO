import Foundation
import Observation
import Synchronization
import XCTest
@testable import Moshi

@MainActor final class PromptStashAndCitationTests: XCTestCase {
    func testStashTrimsDraftAndPersistsEntryWithCompactPreview() throws {
        try withIsolatedDefaults { defaults in
            let store = PromptStashStore(defaults: defaults)
            XCTAssertNil(store.stash(" \r\n\t ", for: "session"))
            XCTAssertTrue(store.entries(for: "session").isEmpty)

            let entry = try XCTUnwrap(store.stash("  Keep this\r\n\t draft.  \n", for: "session"))
            XCTAssertEqual(entry.text, "Keep this\r\n\t draft.")
            XCTAssertEqual(entry.preview, "Keep this draft.")
            XCTAssertNotNil(UUID(uuidString: entry.id))
            XCTAssertEqual(PromptStashStore(defaults: defaults).entries(for: "session"), [entry])
        }
    }

    func testStashBoundsTextAndPreviewAtCharacterBoundaries() throws {
        try withIsolatedDefaults { defaults in
            let store = PromptStashStore(defaults: defaults)
            let character = "👩🏽‍💻"
            let text = String(repeating: character, count: 8_001)
            let entry = try XCTUnwrap(store.stash(text, for: "session"))
            XCTAssertEqual(entry.text, String(repeating: character, count: 8_000))
            XCTAssertEqual(entry.preview, String(repeating: character, count: 59) + "…")

            let prefix = String(repeating: "a", count: 7_999)
            let truncated = try XCTUnwrap(store.stash(prefix + " more", for: "session"))
            XCTAssertEqual(truncated.text, prefix)
            XCTAssertEqual(store.stash(truncated.text, for: "session"), truncated)
        }
    }

    func testStashMovesAnIdenticalDraftToFrontWithItsOriginalIdentity() throws {
        try withIsolatedDefaults { defaults in
            let store = PromptStashStore(defaults: defaults)
            let first = try XCTUnwrap(store.stash("First", for: "session"))
            let second = try XCTUnwrap(store.stash("Second", for: "session"))
            XCTAssertEqual(store.entries(for: "session"), [second, first])

            let duplicate = store.stash("  First\n", for: "session")
            XCTAssertEqual(duplicate, first)
            XCTAssertEqual(store.entries(for: "session"), [first, second])
            XCTAssertEqual(PromptStashStore(defaults: defaults).entries(for: "session"), [first, second])
        }
    }

    func testStashKeepsTheTenNewestDraftsPerSession() throws {
        try withIsolatedDefaults { defaults in
            let store = PromptStashStore(defaults: defaults)
            store.stash("Draft 0", for: "other")
            for index in 0...10 {
                store.stash("Draft \(index)", for: "session")
            }

            let restored = PromptStashStore(defaults: defaults)
            XCTAssertEqual(restored.entries(for: "session").map(\.text), (1...10).reversed().map { "Draft \($0)" })
            XCTAssertEqual(restored.entries(for: "other").map(\.text), ["Draft 0"])
        }
    }

    func testPopRemoveAndClearPersistOnlyForTheRequestedSession() throws {
        try withIsolatedDefaults { defaults in
            let store = PromptStashStore(defaults: defaults)
            let other = PromptStashStore(defaults: defaults)
            let first = try XCTUnwrap(store.stash("Pop", for: "session"))
            let second = try XCTUnwrap(other.stash("Remove", for: "session"))
            let third = try XCTUnwrap(store.stash("Keep", for: "other"))
            XCTAssertEqual(other.entries(for: "session"), [second, first])

            XCTAssertNil(other.pop(id: third.id, for: "session"))
            other.remove(id: first.id, for: "other")
            XCTAssertEqual(other.pop(id: first.id, for: "session"), "Pop")
            XCTAssertNil(store.pop(id: first.id, for: "session"))
            XCTAssertEqual(store.entries(for: "session"), [second])

            store.remove(id: second.id, for: "session")
            XCTAssertTrue(PromptStashStore(defaults: defaults).entries(for: "session").isEmpty)
            store.stash("Clear", for: "session")
            store.clear(for: "session")

            let restored = PromptStashStore(defaults: defaults)
            XCTAssertTrue(restored.entries(for: "session").isEmpty)
            XCTAssertEqual(restored.entries(for: "other"), [third])
        }
    }

    func testRestoreSwapsDraftAndRejectsOversizedReplacementWithoutChangingStash() throws {
        try withIsolatedDefaults { defaults in
            let store = PromptStashStore(defaults: defaults)
            let entry = try XCTUnwrap(store.stash("stashed draft", for: "mac-a:session"))
            XCTAssertNil(store.restore(id: entry.id, replacing: "active draft", for: "mac-b:session"))
            XCTAssertNil(store.restore(id: entry.id, replacing: String(repeating: "x", count: 8_001), for: "mac-a:session"))
            XCTAssertEqual(store.entries(for: "mac-a:session"), [entry])
            XCTAssertEqual(store.restore(id: entry.id, replacing: "active draft", for: "mac-a:session"), entry.text)
            XCTAssertEqual(PromptStashStore(defaults: defaults).entries(for: "mac-a:session").map(\.text), ["active draft"])
        }
    }

    func testStashInvalidatesObservationForTheChangedSession() throws {
        try withIsolatedDefaults { defaults in
            let store = PromptStashStore(defaults: defaults)
            let changes = Mutex(0)
            _ = withObservationTracking {
                store.entries(for: "tracked")
            } onChange: {
                changes.withLock { $0 += 1 }
            }
            store.stash("Other draft", for: "other")
            XCTAssertEqual(changes.withLock { $0 }, 0)
            store.stash("Tracked draft", for: "tracked")
            XCTAssertEqual(changes.withLock { $0 }, 1)
        }
    }

    func testCitationStripsInvisibleCharactersAndPreservesParagraphs() {
        let citation = MessageCitation(
            id: "citation", role: "assistant", roleLabel: "Agent",
            text: " \u{FEFF}First\u{200B}\u{202E}\r\n\r\n  \r\n\t\r\n  indented\rlast\u{2060}\u{E007F} \n"
        )
        XCTAssertEqual(citation.id, "citation")
        XCTAssertEqual(citation.role, "assistant")
        XCTAssertEqual(citation.roleLabel, "Agent")
        XCTAssertEqual(citation.fullText, "First\n\n  indented\nlast")
        XCTAssertEqual(citation.excerpt, "First indented last")

        let automaticID = MessageCitation(role: "tool", roleLabel: "Tool", text: "Output").id
        XCTAssertNotNil(UUID(uuidString: automaticID))
    }

    func testCitationBoundsBothQuoteAndExcerptAtCharacterBoundaries() {
        let character = "👍🏽"
        let citation = MessageCitation(role: "user", roleLabel: "你", text: String(repeating: character, count: 1_201))
        XCTAssertEqual(citation.fullText, String(repeating: character, count: 1_200))
        XCTAssertEqual(citation.excerpt, String(repeating: character, count: 160))
    }

    func testComposerSkipsBlankAndDuplicateQuotesAndCapsTheSelection() throws {
        let composer = CitationComposerState()
        composer.add(role: "user", roleLabel: "你", text: " \u{200B}\u{E007F}\n")
        composer.add(role: "assistant", roleLabel: "Agent", text: "First\r\n\r\nSecond")
        composer.add(role: "user", roleLabel: "你", text: " \u{FEFF}First\n\n \nSecond\n ")
        XCTAssertEqual(composer.citations.map(\.role), ["assistant"])

        for index in 1...6 {
            composer.add(role: "tool", roleLabel: "Tool", text: "Output \(index)")
        }
        XCTAssertEqual(composer.citations.map(\.fullText), ["First\n\nSecond"] + (1...5).map { "Output \($0)" })

        let first = try XCTUnwrap(composer.citations.first)
        composer.remove(id: "missing")
        XCTAssertEqual(composer.citations.first, first)
        composer.remove(id: first.id)
        composer.add(role: "tool", roleLabel: "Tool", text: "Output 6")
        XCTAssertEqual(composer.citations.map(\.fullText), (1...6).map { "Output \($0)" })
        composer.clear()
        XCTAssertTrue(composer.citations.isEmpty)
    }

    func testComposerFormatsQuotesBeforeAnUnmodifiedDraft() {
        let composer = CitationComposerState()
        let draft = "  Keep this draft's spacing.  \n"
        XCTAssertEqual(composer.composePrompt(with: draft), draft)

        composer.add(role: "user", roleLabel: "你", text: "First\r\n\r\nA new paragraph.\nNext line.")
        composer.add(role: "assistant", roleLabel: "\u{200B} Agent\n *review* ", text: "Answer.")
        let quotes = #"""
        > **你**: First
        >
        > A new paragraph.
        > Next line.

        > **Agent \*review\***: Answer.
        """#
        XCTAssertEqual(composer.composePrompt(with: ""), quotes)
        XCTAssertEqual(composer.composePrompt(with: draft), quotes + "\n\n" + draft)
        XCTAssertEqual(composer.citations.count, 2)
    }

    private func withIsolatedDefaults(_ test: (UserDefaults) throws -> Void) throws {
        let suiteName = "PromptStashAndCitationTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        try test(defaults)
    }
}
