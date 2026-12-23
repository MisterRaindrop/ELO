import XCTest

/// A Bot that is still answering shows a spinner in the chat title and in the
/// Bot list; when its reply lands, a notification says so and opens the chat.
@MainActor final class BotStatusUITests: XCTestCase {
    func testWorkingBotSpinsAndNotifiesWhenDone() throws {
        let value = try fixture("BotStatusFixture")
        let conversationID = try XCTUnwrap(value["conversationID"])
        let app = try pairMac(value)
        app.openBot(conversationID)

        // Opening a Bot chat asks once for notifications.
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = springboard.buttons.matching(NSPredicate(format: "label IN {'Allow', '允许'}")).firstMatch
        if allow.waitForExistence(timeout: 5) { allow.tap() }

        let draft = app.element("remoteBot.draft")
        XCTAssertTrue(draft.appears(within: 10))
        draft.tap(); draft.typeText("慢慢回复：明天先做什么？")
        app.buttons["remoteBot.send"].tap()
        let title = app.element("remoteBot.title")
        XCTAssertTrue(waitFor(title, label: "回复中"), "The title shows the Bot working: \(title.label)")
        screenshot("bot-title-working")

        // Back on the list, the row spins too.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let row = app.buttons["remoteBot.\(conversationID)"]
        XCTAssertTrue(row.appears(within: 5))
        XCTAssertTrue(waitFor(row, label: "回复中"), "The list row shows the Bot working: \(row.label)")
        screenshot("bot-list-working")

        // The reply lands while the user is elsewhere: a banner says so.
        let banner = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS '个人助手 回复了你'")).firstMatch
        XCTAssertTrue(banner.appears(within: 20), "A notification announces the reply")
        screenshot("bot-reply-notification")
        XCTAssertFalse(row.label.contains("回复中"), "The spinner stops once the reply lands: \(row.label)")
        banner.tap()
        XCTAssertTrue(app.staticTexts["慢慢想好了：明天先修登录。"].appears(within: 10), "Tapping the notification opens the chat")
    }
}
