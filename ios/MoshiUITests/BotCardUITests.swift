import XCTest

/// A Bot task gets a lock-screen card: what the Agent last said with its steps,
/// then the command it waits on, then the result once it is done.
@MainActor final class BotCardUITests: XCTestCase {
    func testBotTaskCardFollowsTheTask() throws {
        let value = try fixture("BotCardFixture")
        let conversationID = try XCTUnwrap(value["conversationID"])
        let app = try pairMac(value)
        let springboard = enableLiveActivities(app)
        app.openBot(conversationID)
        allowNotificationsIfRequested(springboard)
        let draft = app.element("remoteBot.draft")
        XCTAssertTrue(draft.appears(within: 10))

        // Running: the Agent's last words, the steps, and the Bot's name.
        var card = openCard(springboard)
        XCTAssertTrue(card.text("df_core 是用 Rust").appears(within: 15), "The card shows what the Agent last said")
        XCTAssertTrue(card.text("2/5").exists, "The card shows the steps")
        XCTAssertTrue(card.text("个人助手").exists, "The card is named after the Bot")
        screenshot("bot-card-running")
        closeCard(app)

        // Waiting: the command to approve.
        advance(app, draft, to: "任务状态：waiting_approval")
        card = openCard(springboard)
        XCTAssertTrue(card.text("npm run package:mac").appears(within: 15), "The card shows the command waiting for you")
        XCTAssertTrue(card.text("等你批准").exists)
        screenshot("bot-card-waiting")

        // 批准 on the card answers the Mac without opening the app. On a phone with a passcode iOS
        // asks to unlock first; the simulator has none, so here it runs right away.
        let approveOnCard = springboard.buttons["批准"]
        XCTAssertTrue(approveOnCard.appears(within: 15), "The card offers 批准")
        approveOnCard.tap()
        // The simulator's lock screen now and then drops a tap before it reaches iOS's intent
        // runner (no AppIntents log at all for it); a second tap is what a person would do too.
        if !card.text("已批准").waitForExistence(timeout: 6), approveOnCard.exists { approveOnCard.tap() }
        XCTAssertTrue(card.text("已批准").appears(within: 15), "The card says the approval went through")
        screenshot("bot-card-approved")
        closeCard(app)

        // The next request arrives as a notification once the user has left; 批准 is on it.
        advance(app, draft, to: "任务状态：稍后要你批准")
        XCUIDevice.shared.press(.home)
        let banner = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'git push origin main'")).firstMatch
        XCTAssertTrue(banner.appears(within: 30), "A notification asks for the approval")
        screenshot("bot-notification-approval")
        banner.press(forDuration: 1.2)
        let approveOnNotification = springboard.buttons["批准"]
        XCTAssertTrue(approveOnNotification.appears(within: 15), "The notification offers 批准")
        screenshot("bot-notification-actions")
        approveOnNotification.tap()
        XCTAssertTrue(approveOnNotification.waitForNonExistence(timeout: 10))
        app.activate()
        XCTAssertTrue(draft.appears(within: 10))

        // Done: the result stays on the card for a while.
        advance(app, draft, to: "任务状态：done")
        card = openCard(springboard)
        XCTAssertTrue(card.text("架构说明整理好了").appears(within: 15), "The card shows the result")
        XCTAssertTrue(card.text("完成了任务").exists)
        screenshot("bot-card-done")
        closeCard(app)
    }

    private func advance(_ app: XCUIApplication, _ draft: XCUIElement, to reply: String) {
        XCTAssertTrue(draft.appears(within: 10))
        draft.tap(); draft.typeText("推进任务")
        app.buttons["remoteBot.send"].tap()
        XCTAssertTrue(app.staticTexts[reply].appears(within: 15), "The Mac moved the task on")
    }

}
