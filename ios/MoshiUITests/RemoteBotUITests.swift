import XCTest

@MainActor final class RemoteBotUITests: XCTestCase {
    func testMacBotContactChatKeyboardAndAssociations() throws {
        let value = try fixture("RemoteBotFixture")
        let audio = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Audio/voice-sample.wav")
        let app = try pairMac(value, environment: ["MOSHI_VOICE_TEST_AUDIO": audio.path], reduceAnimations: true)
        reveal(app.buttons["my.appearance"], app)
        app.buttons["my.appearance"].tap()
        app.buttons["theme.light"].tap()
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.buttons["Bot"].tap()
        let contact = app.buttons["remoteBot.\(try XCTUnwrap(value["conversationID"]))"]
        XCTAssertTrue(contact.appears(within: 15))
        screenshot("mac-bot-contacts")
        contact.tap()
        XCTAssertTrue(app.buttons["remoteBot.more"].appears(within: 10))
        let draft = app.element("remoteBot.draft")
        draft.tap(); XCTAssertTrue(app.keyboards.firstMatch.appears(within: 5))
        let chat = app.scrollViews["remoteBot.messages"]
        XCTAssertTrue(chat.exists)
        chat.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.22)).tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        draft.tap(); draft.typeText("你好，今天做什么？")
        app.buttons["remoteBot.send"].tap()
        XCTAssertTrue(app.staticTexts["临时 Bot 已收到"].appears(within: 12))
        XCTAssertTrue(app.buttons["remoteBot.model"].label.contains("GPT-6 Sol"))
        screenshot("mac-bot-contact-chat")
        // Model and thinking depth are chosen beside the draft.
        app.buttons["remoteBot.model"].tap()
        XCTAssertTrue(app.buttons["Mac 默认模型"].appears(within: 5))
        XCTAssertTrue(app.buttons["高"].exists)
        app.tap()
        // Before a session is taken over: the Mac fixture answers the Bot itself.
        try talk(app, draft: draft)
        app.buttons["remoteBot.add"].tap()
        screenshot("mac-bot-associations")
        app.buttons["接管会话"].tap()
        let session = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "临时项目")).firstMatch
        XCTAssertTrue(session.appears(within: 5)); session.tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "已接管 1 个会话")).firstMatch.appears(within: 10))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.buttons["bot.add"].tap()
        app.buttons["newBot"].tap()
        let name = app.textFields["remoteBot.name"]
        XCTAssertTrue(name.appears(within: 5)); name.tap(); name.typeText("手机新 Bot")
        app.buttons["remoteBot.create"].tap()
        XCTAssertTrue(app.staticTexts["手机新 Bot"].appears(within: 15))
    }

    /// Hold to talk: let go and the words wait in the input box (the default), more stretches
    /// join them, slide right for text only, slide left to cancel.
    private func talk(_ app: XCUIApplication, draft: XCUIElement) throws {
        app.buttons["voice.toggle"].tap()
        let hold = app.buttons["voice.hold"]
        XCTAssertTrue(hold.appears(within: 5), "The bar turns into 按住 说话")
        // First press asks for the microphone and speech recognition; it slides away to cancel.
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        hold.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 1.0, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.62)), withVelocity: .fast, thenHoldForDuration: 0.3)
        for _ in 0..<2 {
            let allow = springboard.buttons.matching(NSPredicate(format: "label IN {'Allow', '允许', 'OK', '好'}")).firstMatch
            if allow.waitForExistence(timeout: 4) { allow.tap() }
        }
        waitUntil { !springboard.alerts.firstMatch.exists && hold.isHittable }

        // Let go where it started: the words wait above the talk button, which stays.
        hold.press(forDuration: 6.5)
        XCTAssertEqual(hold.label, "按住说话")
        let preview = app.buttons["voice.draft"]
        let failure = app.descendants(matching: .any)["voice.error"]
        // Apple's recognizer hears the synthetic voice a little differently each time; the end is stable.
        let heard = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "贴给我"), object: preview)
        if XCTWaiter.wait(for: [heard], timeout: 15) != .completed {
            screenshot("voice-not-heard")
            XCTFail("The spoken words did not reach the input box: \(failure.exists ? failure.label : "no error shown")")
        }
        XCTAssertTrue(hold.exists, "Still on 按住 说话 for the next stretch")
        screenshot("voice-draft")

        // A second stretch slid to the right: text only, joined to the first.
        let first = preview.label
        let start = hold.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        let right = app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.62))
        start.press(forDuration: 6.0, thenDragTo: right, withVelocity: .slow, thenHoldForDuration: 0.6)
        let longer = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label.length > %d", first.count + 4), object: preview)
        XCTAssertEqual(XCTWaiter.wait(for: [longer], timeout: 15), .completed, "The second stretch joins the first: \(preview.label)")
        XCTAssertTrue(hold.exists)
        screenshot("voice-two-stretches")

        // Sent only when the user presses 发送.
        let before = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "贴给我")).count
        app.buttons["remoteBot.send"].tap()
        let sent = XCTNSPredicateExpectation(predicate: NSPredicate(format: "count > %d", before), object: app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "贴给我")))
        XCTAssertEqual(XCTWaiter.wait(for: [sent], timeout: 15), .completed, "The words are sent")
        XCTAssertTrue(app.staticTexts["临时 Bot 已收到"].exists)
        XCTAssertTrue(preview.waitForNonExistence(timeout: 5), "The input box is empty after sending")

        // Slide to the left: nothing is kept.
        let left = app.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.62))
        hold.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 3.0, thenDragTo: left, withVelocity: .slow, thenHoldForDuration: 0.6)
        waitUntil { hold.isHittable && !app.element("voice.text").exists }
        XCTAssertFalse(preview.exists, "A cancelled press keeps nothing")
        app.buttons["voice.toggle"].tap()
        XCTAssertTrue(draft.appears(within: 5))
        // Leave as the rest of the test expects it: keyboard down.
        app.scrollViews["remoteBot.messages"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.22)).tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
    }
}
