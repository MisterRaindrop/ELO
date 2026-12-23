import XCTest

@MainActor final class MacTerminalRecoveryUITests: XCTestCase {
    @MainActor override func tearDown() async throws {
        XCUIDevice.shared.orientation = .portrait
        if let testRun, testRun.failureCount > 0 {
            print(XCUIApplication().debugDescription)
            screenshot("terminal-recovery-failure")
        }
    }
    func testUncertainInputManualReconnectAndForegroundRestore() throws {
        let value = try fixture("TerminalRecoveryFixture")
        let app = try pairMac(value, reduceAnimations: true)
        let task = app.openFixtureSession()
        let status = app.staticTexts["terminal.status"]; waitStatus(status, "已连接 · SSH")
        let draft = app.textViews["terminal.draft"]
        XCTAssertTrue(draft.appears(within: 5)); draft.tap()
        draft.typeText("按你说的做 STDDEV 吧")
        draft.typeText("误")
        draft.typeText(XCUIKeyboardKey.delete.rawValue)
        XCTAssertEqual(draft.value as? String, "按你说的做 STDDEV 吧")
        XCTAssertTrue(app.keyboards.firstMatch.appears(within: 5))
        assertSingleKeyRow(app)
        screenshot("terminal-composer-chinese")
        app.buttons["terminal.send"].tap()
        let input = app.buttons["terminal.key.Ctrl-C"]
        waitStatus(status, "连接已断开")
        XCTAssertFalse(input.isEnabled)
        let warning = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "输入未确认送达")).firstMatch
        XCTAssertTrue(warning.exists)
        app.buttons["terminal.reconnect"].tap(); waitStatus(status, "已连接 · SSH")
        XCTAssertFalse(warning.exists); XCTAssertTrue(input.isEnabled)
        XCTAssertEqual(draft.value as? String, "按你说的做 STDDEV 吧")
        app.buttons["terminal.send"].tap()
        let cleared = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", ""), object: draft)
        XCTAssertEqual(XCTWaiter.wait(for: [cleared], timeout: 10), .completed)
        draft.tap(); draft.typeText("草稿保留\n下一行")
        app.buttons["terminal.inputMode"].tap()
        XCTAssertFalse(draft.exists)
        assertSingleKeyRow(app)
        screenshot("terminal-direct-thin-cursor")
        app.typeText("j")
        app.buttons["terminal.inputMode"].tap()
        XCTAssertTrue(draft.appears(within: 5)); XCTAssertEqual(draft.value as? String, "草稿保留\n下一行")
        screenshot("terminal-multiline-draft")
        app.buttons["terminal.keyboard"].tap()
        XCUIDevice.shared.press(.home); app.activate()
        waitStatus(status, "已连接 · SSH"); XCTAssertTrue(input.isEnabled); input.tap()
        orient(.landscapeLeft, app: app, landscape: true)
        XCTAssertTrue(input.isHittable)
        orient(.portrait, app: app, landscape: false)
        screenshot("recovered-terminal-without-replayed-input")
        app.navigationBars.buttons.element(boundBy: 0).tap(); XCTAssertTrue(task.appears(within: 10))
    }
    private func waitStatus(_ status: XCUIElement, _ value: String) {
        XCTAssertTrue(status.wait(for: \.label, toEqual: value, timeout: 15))
    }
    private func orient(_ orientation: UIDeviceOrientation, app: XCUIApplication, landscape: Bool) {
        XCUIDevice.shared.orientation = orientation
        var previous = CGRect.zero
        let stable = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in MainActor.assumeIsolated {
            let back = app.navigationBars.buttons.element(boundBy: 0); let frame = back.frame
            defer { previous = frame }
            return (app.frame.width > app.frame.height) == landscape && back.isHittable && frame == previous && frame != .zero
        } }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [stable], timeout: 10), .completed)
    }

    /// Keys are labelled with words, so the only "esc" must be our own key row's;
    /// a second one means the system or an old accessory added another row.
    private func assertSingleKeyRow(_ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        let escKeys = app.buttons.matching(NSPredicate(format: "label == 'esc'"))
        XCTAssertEqual(escKeys.count, 1, "The terminal must have only one input accessory", file: file, line: line)
        XCTAssertEqual(escKeys.firstMatch.identifier, "terminal.key.Esc", file: file, line: line)
    }
}
