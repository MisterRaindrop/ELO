import XCTest

@MainActor final class ToolCardsUITests: XCTestCase {
    func testProcessDisclosuresFileReviewAndFailure() {
        let app = launchMoshi(["--tool-cards-ui-test"])
        let process = app.buttons["chat.process.process:fixture"]
        let shell = app.buttons["chat.tool.2"]
        XCTAssertTrue(process.appears(within: 10))
        XCTAssertFalse(shell.exists)
        let header = process.frame
        let waiting = app.buttons["sessionChat.waiting.terminal"]
        XCTAssertTrue(waiting.appears())
        let toggle = app.buttons["approval.collapse"]
        toggle.tap()
        waitUntil { !waiting.exists }
        toggle.tap()
        XCTAssertTrue(waiting.appears())
        let waitingY = waiting.frame.minY
        process.tap()
        XCTAssertTrue(shell.appears())
        waitUntil { waiting.frame.minY > waitingY + 100 }
        XCTAssertEqual(process.frame.minY, header.minY, accuracy: 2)
        XCTAssertEqual(process.frame.height, header.height, accuracy: 2)
        XCTAssertTrue(shell.label.contains("git status --short"))
        XCTAssertTrue(app.buttons["chat.tool.1"].label.contains("Approved"))
        let toolHeader = shell.frame
        let expandedY = waiting.frame.minY
        shell.tap()
        XCTAssertTrue(app.staticTexts["ok"].appears())
        waitUntil { waiting.frame.minY > expandedY + 40 }
        // The header's accessibility frame must stay on its own line. A
        // cell-sized frame sends a normal tap into the selectable output.
        XCTAssertEqual(process.frame.minY, header.minY, accuracy: 2)
        XCTAssertEqual(process.frame.height, header.height, accuracy: 2)
        XCTAssertEqual(shell.frame.minY, toolHeader.minY, accuracy: 2)
        XCTAssertEqual(shell.frame.height, toolHeader.height, accuracy: 2)
        process.tap()
        waitUntil { !shell.exists }
        waitUntil { abs(waiting.frame.minY - waitingY) <= 2 }
        process.tap()
        XCTAssertTrue(app.staticTexts["ok"].appears(), "nested disclosure survives parent collapse")
        shell.tap()

        let thinking = app.buttons["chat.thinking.thought"]
        thinking.tap()
        XCTAssertTrue(app.staticTexts["Inspect the project before editing."].appears())
        thinking.tap()
        app.buttons["chat.openFile.5"].tap()
        waitUntil { app.staticTexts["toolCards.action"].label == "/repo/Package.swift" }

        let edit = app.buttons["chat.tool.3"]
        edit.tap()
        let addedLine = app.buttons.matching(NSPredicate(format: "label CONTAINS 'let backoff = 2'")).firstMatch
        XCTAssertTrue(addedLine.appears())
        addedLine.tap()
        XCTAssertTrue(app.buttons["提意见"].appears())
        XCTAssertTrue(app.buttons["解释改动"].exists)
        XCTAssertTrue(app.buttons["补单测"].exists)
        XCTAssertTrue(app.buttons["回滚此文件"].exists)
        screenshot("tool-cards-expanded")
        app.buttons["提意见"].tap()
        let comment = app.element("chat.diff.reviewComment")
        XCTAssertTrue(comment.appears())
        comment.tap()
        comment.typeText("Why two?")
        app.buttons["加入输入框"].tap()
        waitUntil { app.staticTexts["toolCards.action"].label.contains("App.swift") }
        edit.tap()
        let patch = app.buttons["chat.tool.4"]
        patch.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS '新说明'")).firstMatch.appears())
        patch.tap()

        let failed = app.buttons["chat.tool.6"]
        XCTAssertTrue(failed.label.contains("make lint"))
        failed.tap()
        XCTAssertTrue(app.staticTexts["lint failed: 2 errors"].appears())
        XCTAssertTrue(app.buttons["sessionChat.waiting.terminal"].exists)
        screenshot("tool-cards-failure-stop-waiting")
    }

    func testComposerOffersStopAndQueueTogetherOnlyWithDraft() {
        let app = launchMoshi(["--tool-cards-ui-test"])
        let stop = app.buttons["sessionChat.interrupt"]
        let send = app.buttons["composer.send"]
        XCTAssertTrue(stop.appears(within: 10))
        XCTAssertEqual(app.buttons.matching(identifier: "sessionChat.interrupt").count, 1)
        XCTAssertFalse(send.exists)
        stop.tap()
        let draft = app.element("composer.input")
        draft.tap()
        draft.typeText("follow up")
        XCTAssertTrue(send.appears())
        XCTAssertTrue(stop.exists)
        send.tap()
        waitUntil { !send.exists && stop.isEnabled }
        stop.tap()
        XCTAssertEqual(app.staticTexts["toolCards.interrupts"].label, "已发送 Esc 2 次")
    }
}
