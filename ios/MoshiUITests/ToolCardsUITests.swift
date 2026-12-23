import XCTest

@MainActor final class ToolCardsUITests: XCTestCase {
    func testToolCallsRenderAsCommandDiffAndFailureCards() {
        let app = launchMoshi(["--tool-cards-ui-test"])

        let bash = app.buttons.matching(NSPredicate(format: "label == 'Bash'")).firstMatch
        XCTAssertTrue(bash.appears(within: 10))
        XCTAssertEqual(bash.value as? String, "swift test --package-path Packages/MoshiCore")
        XCTAssertEqual(app.buttons["shell"].value as? String, "git status --short")
        XCTAssertTrue(app.staticTexts["+2"].exists); XCTAssertTrue(app.staticTexts["−1"].exists)

        app.buttons["shell"].tap()
        XCTAssertTrue(app.staticTexts["$ git status --short"].appears(within: 5))
        app.buttons["Edit"].tap()
        XCTAssertTrue(app.staticTexts["let backoff = 2"].appears(within: 5))
        XCTAssertTrue(app.staticTexts["let retries = 1"].exists)
        app.buttons["apply_patch"].tap()
        XCTAssertTrue(app.staticTexts["README.md"].appears(within: 5))
        XCTAssertTrue(app.staticTexts["新说明"].exists)
        screenshot("tool-cards-expanded")

        app.swipeUp()
        let failed = app.buttons.matching(NSPredicate(format: "label == 'Bash' AND value == 'make lint'")).firstMatch
        failed.tap()
        XCTAssertTrue(app.staticTexts["lint failed: 2 errors"].appears(within: 5))
        app.buttons["sessionChat.interrupt"].tap(); app.buttons["sessionChat.interrupt"].tap()
        XCTAssertEqual(app.staticTexts["toolCards.interrupts"].label, "已发送 Esc 2 次")
        XCTAssertTrue(app.buttons["sessionChat.waiting.terminal"].exists)
        screenshot("tool-cards-failure-stop-waiting")
    }
}
