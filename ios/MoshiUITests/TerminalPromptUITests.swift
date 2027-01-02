import XCTest

/// Claude asks a multiple-choice question the phone cannot answer for the user:
/// nothing floats over the terminal, so the choices Claude draws at the bottom
/// stay visible and are picked with the arrow keys and Enter. The next prompt,
/// one the Mac can answer, floats as a card that the user can put away.
@MainActor final class TerminalPromptUITests: XCTestCase {
    func testChoiceStaysVisibleAndAnswerableCardCanBePutAway() throws {
        let value = try fixture("TerminalPromptFixture")
        let app = try pairMac(value)
        app.openFixtureSession()
        app.selectSessionMode("Ghostty 终端")
        XCTAssertTrue(app.staticTexts["terminal.status"].wait(for: \.label, toEqual: "已连接 · SSH", timeout: 10))

        // The question is open, but no card covers the choices.
        let card = app.element("approval.card")
        XCTAssertFalse(card.waitForExistence(timeout: 8), "No card hides a choice the phone cannot answer")
        screenshot("prompt-choice-visible")

        // Pick the second choice with the arrow keys.
        app.buttons["terminal.directionPad.toggle"].tap()
        let down = app.buttons["terminal.direction.down"]
        XCTAssertTrue(down.appears(within: 5))
        down.tap()
        let enter = app.buttons["terminal.direction.enter"]
        waitUntil { enter.isHittable && enter.isEnabled }
        enter.tap()
        app.buttons["terminal.directionPad.close"].tap()

        // Next, a command the Mac can approve: its card floats, and can be put away.
        XCTAssertTrue(card.appears(within: 15), "An answerable prompt floats over the terminal")
        XCTAssertTrue(app.buttons["approval.allow"].exists)
        app.buttons["approval.collapse"].tap()
        waitUntil { !app.buttons["approval.allow"].exists }
        XCTAssertTrue(card.exists)
        screenshot("prompt-answerable-card")
        app.buttons["approval.dismiss"].tap()
        XCTAssertTrue(card.waitForNonExistence(timeout: 5), "The card can be put away")
        // It stays away while the same prompt is open.
        XCTAssertFalse(card.waitForExistence(timeout: 6))
        screenshot("prompt-card-put-away")
    }
}
