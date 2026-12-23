import XCTest

/// Runs only with the Mac comparison test's fake Agent pane (ChatQueueFixture).
@MainActor final class SessionChatQueueUITests: XCTestCase {
    func testMessagesQueuedWhileWorkingGoOutOnePerTurnEvenWithChatHidden() throws {
        let value = try fixture("ChatQueueFixture")
        let app = try pairMac(value)
        app.openFixtureSession()
        let queue = app.buttons["sessionChat.queue"]
        XCTAssertTrue(queue.appears(within: 10), "a working Agent offers queuing instead of sending")
        let draft = app.element("sessionChat.draft")
        for text in ["排队消息一", "排队消息二"] {
            draft.tap(); draft.typeText(text)
            queue.tap()
        }
        let queued = app.descendants(matching: .any).matching(identifier: "sessionChat.queued")
        waitUntil { queued.count == 2 }
        screenshot("chat-queue-two-waiting")

        app.buttons["sessionChat.interrupt"].tap()
        // Delivery continues while the chat is hidden behind the terminal.
        app.selectSessionMode("Ghostty 终端")
        XCTAssertTrue(app.textViews["terminal.draft"].appears(within: 5))
        XCTAssertFalse(app.buttons["terminal.queueFailed"].exists)
        app.selectSessionMode("原生聊天")
        waitUntil(timeout: 20) { queued.count == 0 && app.staticTexts["排队消息二"].exists }
        XCTAssertTrue(app.staticTexts["排队消息一"].exists)
        waitUntil(timeout: 10) { app.buttons["sessionChat.send"].exists }
        screenshot("chat-queue-delivered")
    }
}
