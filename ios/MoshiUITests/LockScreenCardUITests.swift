import XCTest

/// The lock-screen card says what to act on: the pending command while the
/// Agent waits, then the Agent's closing words once the turn ends.
@MainActor final class LockScreenCardUITests: XCTestCase {
    func testCardShowsThePendingCommandThenTheSummary() throws {
        let value = try fixture("LockScreenCardFixture")
        let app = try pairMac(value)
        let springboard = enableLiveActivities(app)
        // The card follows the session last opened in the terminal.
        app.openFixtureSession()
        XCTAssertTrue(app.staticTexts["terminal.status"].wait(for: \.label, toEqual: "已连接 · SSH", timeout: 10))
        app.navigationBars.buttons.element(boundBy: 0).tap()

        // The Mac's Agent now asks to run a command.
        app.searchFields.firstMatch.buttons.firstMatch.tap()
        let allowOnPhone = app.buttons["home.approval.allow"]
        XCTAssertTrue(allowOnPhone.appears(within: 20))
        let waiting = openCard(springboard)
        XCTAssertTrue(waiting.text("需要你确认").appears(within: 15))
        XCTAssertTrue(waiting.text("npm test").exists, "The card shows the command waiting for approval")
        XCTAssertTrue(waiting.text("跨语言测试").exists, "The card is titled with the task")
        XCTAssertTrue(waiting.text("test · 临时 Mac · Claude Code").exists, "The card names the session, host and Agent")
        screenshot("lock-card-waiting")
        closeCard(app)

        // Approve from the phone; the Agent works, then finishes.
        waitUntil { app.state == .runningForeground && allowOnPhone.isHittable }
        allowOnPhone.tap()
        XCTAssertTrue(allowOnPhone.waitForNonExistence(timeout: 15))
        let done = openCard(springboard)
        XCTAssertTrue(done.text("本轮已完成").appears(within: 15))
        XCTAssertTrue(done.text("测试全部通过").exists, "The card shows the Agent's closing words")
        screenshot("lock-card-finished")
        closeCard(app)
    }
}

@MainActor extension XCTestCase {
    func allowNotificationsIfRequested(_ springboard: XCUIApplication) {
        let allow = springboard.buttons.matching(NSPredicate(format: "label IN {'Allow', '允许'}")).firstMatch
        if allow.waitForExistence(timeout: 3) { allow.tap() }
    }

    func enableLiveActivities(_ app: XCUIApplication) -> XCUIApplication {
        let notifications = app.buttons.matching(NSPredicate(format: "label BEGINSWITH '通知与灵动岛'")).firstMatch
        reveal(notifications, app)
        notifications.tap()
        let toggle = app.switches["锁屏状态与会话提醒"]
        XCTAssertTrue(toggle.appears(within: 5))
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        if toggle.value as? String != "1" {
            toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
            allowNotificationsIfRequested(springboard)
        }
        waitUntil { toggle.value as? String == "1" }
        app.navigationBars.buttons.firstMatch.tap()
        return springboard
    }

    // Notification Center shows the same Live Activities as the lock screen.
    func openCard(_ springboard: XCUIApplication) -> XCUIApplication {
        XCUIDevice.shared.press(.home)
        let top = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.005))
        top.press(forDuration: 0.1, thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.7)))
        return springboard
    }

    func closeCard(_ app: XCUIApplication) {
        XCUIDevice.shared.press(.home)
        app.activate()
    }
}

@MainActor extension XCUIApplication {
    func text(_ part: String) -> XCUIElement {
        descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch
    }
}
