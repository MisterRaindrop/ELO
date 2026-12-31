import XCTest

/// Runs only with the Mac comparison test's fake Agent pane (ChatQueueFixture).
@MainActor final class SessionChatQueueUITests: XCTestCase {
    func testMessagesQueuedWhileWorkingGoOutOnePerTurnEvenWithChatHidden() throws {
        let value = try fixture("ChatQueueFixture")
        let app = try pairMac(value)
        app.openFixtureSession()
        let queue = app.buttons["sessionChat.queue"]
        let stop = app.buttons["sessionChat.interrupt"]
        XCTAssertTrue(stop.appears(within: 10))
        XCTAssertFalse(queue.exists)
        let draft = app.element("sessionChat.draft")
        for text in ["排队消息一", "排队消息二"] {
            draft.tap(); draft.typeText(text)
            XCTAssertTrue(queue.appears())
            XCTAssertTrue(stop.exists)
            queue.tap()
            waitUntil { !queue.exists }
        }
        let queued = app.descendants(matching: .any).matching(identifier: "sessionChat.queued")
        waitUntil { queued.count == 2 }
        XCTAssertTrue(app.element("chat.queue.heading").exists)
        XCTAssertTrue(app.buttons["chat.queue.merge"].exists)
        screenshot("chat-queue-two-waiting")

        waitUntil { stop.isEnabled }
        stop.tap()
        // Delivery continues while the chat is hidden behind the terminal.
        app.selectSessionMode("Ghostty 终端")
        XCTAssertTrue(app.textViews["terminal.draft"].appears(within: 5))
        XCTAssertFalse(app.buttons["terminal.queueFailed"].exists)
        app.selectSessionMode("原生聊天")
        waitUntil(timeout: 20) { queued.count == 0 && app.staticTexts["排队消息二"].exists }
        XCTAssertTrue(app.staticTexts["排队消息一"].exists)
        waitUntil(timeout: 10) { !stop.exists }
        draft.tap()
        draft.typeText("完成")
        XCTAssertTrue(app.buttons["sessionChat.send"].appears())
        XCTAssertFalse(queue.exists)
        screenshot("chat-queue-delivered")
    }
}
