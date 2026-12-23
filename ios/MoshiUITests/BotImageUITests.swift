import XCTest

/// Bot chat: the model and thinking depth sit beside the draft, recent photos
/// are added from + or from the fresh-photo offer, and sent images show in the chat.
@MainActor final class BotImageUITests: XCTestCase {
    func testPhotosAreSentToTheBotAndModelIsShown() throws {
        let value = try fixture("BotImageFixture")
        let app = try pairMac(value)
        app.openBot(try XCTUnwrap(value["conversationID"]))

        // Model and thinking depth are visible where the message is written.
        let model = app.buttons["remoteBot.model"]
        XCTAssertTrue(model.appears(within: 10))
        XCTAssertTrue(waitFor(model, label: "GPT-6 Sol"), "Model label: \(model.label)")
        XCTAssertTrue(model.label.contains("自动"), "Thinking depth label: \(model.label)")
        model.tap(); app.buttons["高"].tap()
        XCTAssertTrue(waitFor(model, label: "思考深度 高"), "Thinking depth after choosing 高: \(model.label)")

        // + → 添加图片 asks for photo access, then lists recent photos.
        app.buttons["remoteBot.add"].tap()
        app.buttons["添加图片"].tap()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = springboard.buttons.matching(NSPredicate(format: "label IN {'Allow Full Access', '允许完全访问'}")).firstMatch
        XCTAssertTrue(allow.appears(within: 10), "Photo access is asked on first use"); allow.tap()
        let cells = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'recentPhoto.' AND NOT (identifier IN {'recentPhoto.suggestion', 'recentPhoto.dismiss', 'recentPhoto.library'})"))
        XCTAssertTrue(cells.element(boundBy: 1).appears(within: 10))
        cells.element(boundBy: 1).tap()
        let chips = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'botImage.'"))
        XCTAssertTrue(waitForCount(chips, 1), "The picked photo is shown above the draft")

        // Coming back to the app offers the newest photo once.
        XCUIDevice.shared.press(.home); app.activate()
        let suggestion = app.buttons["recentPhoto.suggestion"]
        XCTAssertTrue(suggestion.appears(within: 10), "A fresh photo is offered in the Bot chat")
        screenshot("bot-photo-suggestion")
        suggestion.tap()
        XCTAssertTrue(waitForCount(chips, 2), "The offered photo joins the draft")
        screenshot("bot-photo-chips")

        let draft = app.element("remoteBot.draft")
        draft.tap(); draft.typeText("看看这两张图")
        app.buttons["remoteBot.send"].tap()
        let sent = app.staticTexts["看看这两张图"]
        XCTAssertTrue(sent.appears(within: 15))
        // The draft's chips are gone; the two images now belong to the sent message.
        XCTAssertTrue(waitForCount(chips, 2))
        let movedIntoChat = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in MainActor.assumeIsolated {
            chips.allElementsBoundByIndex.allSatisfy { $0.frame.maxY < draft.frame.minY - 20 }
        } }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [movedIntoChat], timeout: 10), .completed, "Sent images are in the chat, not the draft")
        chips.firstMatch.tap()
        XCTAssertTrue(app.buttons["botImage.close"].appears(within: 5), "A sent image opens full screen")
        screenshot("bot-photo-viewer")
        app.buttons["botImage.close"].tap()
        screenshot("bot-photo-sent")
    }
}
