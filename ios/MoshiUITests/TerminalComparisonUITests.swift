import XCTest

@MainActor final class TerminalComparisonUITests: XCTestCase {
    func testChinesePartialRefreshKeyboardAndReconnect() throws {
        let value = try fixture("TerminalHistoryFixture")
        let app = try pairMac(value)
        let task = app.openFixtureSession()
        app.selectSessionMode("Ghostty 终端")
        XCTAssertTrue(app.staticTexts["terminal.status"].wait(for: \.label, toEqual: "已连接 · SSH", timeout: 10))
        let terminal = app.element("liveTerminal")
        let keyboard = app.keyboards.firstMatch
        let draft = app.textViews["terminal.draft"]
        waitUntil { terminal.value as? String == "全屏终端" }
        screenshot("comparison-empty-dim-prompt")
        draft.tap(); waitUntil { keyboard.exists }
        draft.typeText("草稿测试")
        for identifier in ["terminal.inputMode", "terminal.keyboard", "terminal.send"] {
            let button = app.buttons[identifier]
            XCTAssertTrue(button.isHittable, identifier)
            XCTAssertGreaterThanOrEqual(button.frame.width, 44, identifier)
            XCTAssertGreaterThanOrEqual(button.frame.height, 44, identifier)
        }
        app.buttons["terminal.send"].tap()
        waitUntil { draft.value as? String == "" }
        app.buttons["terminal.inputMode"].tap()
        waitUntil { !draft.exists && keyboard.exists }
        app.typeText("当前什么状态")
        screenshot("comparison-chinese-partial-repaint")
        app.typeText(XCUIKeyboardKey.delete.rawValue + XCUIKeyboardKey.delete.rawValue)
        app.typeText("进度")
        screenshot("comparison-chinese-delete-and-replace")
        for _ in 0..<3 {
            let short = terminal.frame.height
            app.buttons["terminal.keyboard"].tap()
            waitUntil { !keyboard.exists && terminal.frame.height > short + 80 }
            let tall = terminal.frame.height
            app.buttons["terminal.keyboard"].tap()
            waitUntil { keyboard.exists && terminal.frame.height < tall - 80 }
        }
        app.buttons["terminal.keyboard"].tap(); waitUntil { !keyboard.exists }
        app.buttons["terminal.menu"].tap()
        app.buttons["查看 tmux 历史"].tap()
        XCTAssertTrue(app.navigationBars["终端历史"].appears(within: 5))
        app.swipeUp(); app.swipeDown()
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.appears(within: 5))
        search.tap(); search.typeText("已保存历史 19")
        XCTAssertTrue(app.staticTexts["已保存历史 19"].appears(within: 5))
        screenshot("comparison-read-only-history")
        for name in ["取消", "Cancel", "关闭", "Close"] where app.buttons[name].exists {
            app.buttons[name].tap()
            break
        }
        app.buttons["完成"].tap()
        app.selectSessionMode("原生聊天")
        XCTAssertTrue(app.staticTexts["今天任务是什么？"].appears(within: 8))
        XCTAssertTrue(app.staticTexts["GPT-6 Sol"].exists)
        app.buttons["读取任务列表"].tap()
        XCTAssertTrue(app.staticTexts["输入测试、历史搜索、预览验收"].appears(within: 5))
        screenshot("native-session-chat-tool-result")
        app.selectSessionMode("Ghostty 终端")
        app.buttons["terminal.menu"].tap()
        app.buttons["重新连接"].tap()
        XCTAssertTrue(app.staticTexts["terminal.status"].wait(for: \.label, toEqual: "已连接 · SSH", timeout: 10))
        screenshot("comparison-reconnected")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(task.appears(within: 5)); task.tap()
        XCTAssertTrue(app.staticTexts["terminal.status"].wait(for: \.label, toEqual: "已连接 · SSH", timeout: 10))
    }
    @MainActor override func tearDown() async throws {
        screenshot("comparison-final-state")
    }
}
