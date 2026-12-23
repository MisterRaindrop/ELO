import XCTest

/// A Bot conversation longer than a screen: the newest message must be in view
/// when the chat opens and stay above the draft once the keyboard is up.
@MainActor final class BotScrollUITests: XCTestCase {
    func testLastMessageStaysVisibleWhenTheKeyboardOpens() throws {
        let value = try fixture("BotScrollFixture")
        let app = try pairMac(value, reduceAnimations: true)
        app.openBot(try XCTUnwrap(value["conversationID"]))

        let last = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "最后一条：检查完毕")).firstMatch
        let draft = app.element("remoteBot.draft")
        XCTAssertTrue(draft.appears(within: 10))
        XCTAssertTrue(last.appears(within: 10))
        assertVisible(last, above: draft, app: app, "on open")

        draft.tap()
        let keyboard = app.keyboards.firstMatch
        var previous = CGRect.zero
        waitUntil(timeout: 5) {
            guard keyboard.exists, draft.exists else { return false }
            let frame = keyboard.frame
            defer { previous = frame }
            return !frame.isEmpty && frame == previous && draft.frame.maxY <= frame.minY + 1
        }
        assertVisible(last, above: draft, app: app, "after the keyboard opened")
    }

    private func assertVisible(_ element: XCUIElement, above draft: XCUIElement, app: XCUIApplication, _ moment: String,
                               file: StaticString = #filePath, line: UInt = #line) {
        screenshot("bot-scroll-\(moment)")
        let frame = element.frame, limit = draft.frame.minY
        XCTAssertGreaterThan(frame.minY, app.navigationBars.firstMatch.frame.maxY - 1, "Last message is under the navigation bar \(moment)", file: file, line: line)
        XCTAssertLessThanOrEqual(frame.maxY, limit, "Last message (maxY \(frame.maxY)) is hidden behind the draft (minY \(limit)) \(moment)", file: file, line: line)
    }
}
