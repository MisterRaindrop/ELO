import XCTest

@MainActor final class TerminalDirectionPadUITests: XCTestCase {
    @MainActor override func tearDown() async throws { XCUIDevice.shared.orientation = .portrait }
    func testDirectionalLayoutAndRepeatedInputKeepDraft() throws {
        let value = try fixture("DirectionPadFixture")
        let app = try pairMac(value)
        let task = app.openFixtureSession()
        XCTAssertTrue(app.staticTexts["terminal.status"].wait(for: \.label, toEqual: "已连接 · SSH", timeout: 10))
        let draft = app.textViews["terminal.draft"]; draft.tap(); draft.typeText("保留这段草稿")
        XCTAssertTrue(app.keyboards.firstMatch.appears(within: 5))
        // The default row starts with tab; the rest are a swipe away.
        for id in ["Tab", "enter", "space", "Esc"] {
            XCTAssertTrue(app.buttons["terminal.key.\(id)"].isHittable, "\(id) is off the key row")
        }
        screenshot("terminal-key-row")
        let row = app.scrollViews.containing(.button, identifier: "terminal.key.Tab").firstMatch
        row.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: row.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5)))
        let dpad = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: app.buttons["terminal.directionPad.toggle"])
        XCTAssertEqual(XCTWaiter.wait(for: [dpad], timeout: 5), .completed)
        XCTAssertTrue(app.buttons["terminal.key.Ctrl-C"].isHittable)
        screenshot("terminal-key-row-scrolled")
        app.buttons["terminal.key.bksp"].tap()
        XCTAssertEqual(draft.value as? String, "保留这段草", "backspace edits the draft while composing")
        app.buttons["terminal.key.space"].tap()
        XCTAssertEqual(draft.value as? String, "保留这段草 ")
        app.buttons["terminal.key.bksp"].tap(); draft.typeText("稿")
        app.buttons["terminal.directionPad.toggle"].tap()
        let up = app.buttons["terminal.direction.up"], down = app.buttons["terminal.direction.down"]
        let left = app.buttons["terminal.direction.left"], right = app.buttons["terminal.direction.right"]
        let enter = app.buttons["terminal.direction.enter"]
        XCTAssertTrue(up.appears(within: 5))
        XCTAssertLessThan(up.frame.midY, enter.frame.midY); XCTAssertGreaterThan(down.frame.midY, enter.frame.midY)
        XCTAssertLessThan(left.frame.midX, enter.frame.midX); XCTAssertGreaterThan(right.frame.midX, enter.frame.midX)
        app.buttons["terminal.direction.backspace"].tap()
        XCTAssertEqual(draft.value as? String, "保留这段草")
        draft.typeText("稿")
        for button in [up, up, down, left, right, enter] { XCTAssertTrue(button.isHittable); button.tap() }
        XCTAssertTrue(up.isHittable, "Pad stays open for consecutive navigation")
        XCTAssertTrue(app.keyboards.firstMatch.exists, "Directional input must not hide the keyboard")
        screenshot("direction-pad-portrait")
        app.buttons["terminal.directionPad.close"].tap()
        XCTAssertFalse(up.exists); XCTAssertEqual(draft.value as? String, "保留这段草稿")
        app.buttons["terminal.keyboard"].tap()
        app.buttons["terminal.directionPad.toggle"].tap()
        XCTAssertTrue(up.appears(within: 5))
        XCUIDevice.shared.orientation = .landscapeLeft
        let landscape = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in MainActor.assumeIsolated { app.frame.width > app.frame.height && right.isHittable && down.isHittable } }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [landscape], timeout: 10), .completed)
        screenshot("direction-pad-landscape")
        app.buttons["terminal.directionPad.close"].tap()
        XCTAssertEqual(draft.value as? String, "保留这段草稿")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(task.appears(within: 10))
    }
}
