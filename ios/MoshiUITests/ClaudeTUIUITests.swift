import XCTest

/// The Claude TUI style, switched from the terminal's ⋯ menu: keycaps on the
/// terminal, `⏺ / ⎿` lines in the chat, and numbered permission choices.
/// Uses the chat approval fixture's five prompts.
@MainActor final class ClaudeTUIUITests: XCTestCase {
    func testClaudeStyleChatAnswersPromptsWithNumberedChoices() throws {
        let value = try fixture("ChatApprovalFixture")
        let app = try pairMac(value)
        app.openFixtureSession()
        app.selectSessionMode("Ghostty 终端", style: "Claude TUI")
        XCTAssertTrue(app.buttons["terminal.key.Tab"].appears(within: 5))
        app.textViews["terminal.draft"].tap(); app.textViews["terminal.draft"].typeText("make test")
        screenshot("tui-terminal")
        app.buttons["terminal.keyboard"].tap()

        app.selectSessionMode("原生聊天")
        XCTAssertTrue(app.descendants(matching: .any)["tui.banner"].appears(within: 10))
        XCTAssertTrue(app.staticTexts["> 清理构建目录"].exists, "The user's message is a > line")
        let tool = app.buttons["tui.tool.t1"]
        XCTAssertTrue(tool.exists, "The tool call is a ⏺ line")
        XCTAssertTrue(tool.label.contains("Bash") && tool.label.contains("ls build") && tool.label.contains("App.o"), tool.label)
        let detail = app.staticTexts["approval.detail"]
        XCTAssertTrue(detail.appears(within: 10))
        XCTAssertTrue(detail.label.contains("rm -rf build"))
        screenshot("tui-chat-approval")
        // 2. No: the first tap selects it, the second answers.
        let deny = app.buttons["approval.deny"]
        deny.tap()
        waitUntil { deny.value as? String == "已选中，再点一次确认" }
        deny.tap()
        waitUntil { detail.exists && detail.label.contains("/repo/App.swift") }
        // The next prompt starts on 1. Yes, so one tap answers.
        waitUntil { app.buttons["approval.allow"].value as? String == "已选中，再点一次确认" }
        app.buttons["approval.allow"].tap()
        XCTAssertTrue(app.buttons["tui.approval.option.2"].appears())
        app.buttons["tui.approval.option.2"].tap()
        XCTAssertTrue(app.buttons["tui.question.0.0"].appears())
        app.buttons["tui.question.0.0"].tap()
        app.buttons["tui.question.0.2"].tap()
        app.buttons["tui.question.1.1"].tap()
        app.buttons["tui.question.submit"].tap()
        waitUntil { detail.exists && detail.label.contains("curl example.invalid") }
        XCTAssertFalse(app.buttons["approval.allow"].exists)
        XCTAssertTrue(app.buttons["sessionChat.waiting.terminal"].exists)
        screenshot("tui-chat-terminal-only")
    }
}
