import XCTest

/// Several board tasks are linked to a Bot in one go, as on the Mac: each gets a
/// thread of its own that opens from the bar above the composer.
@MainActor final class TaskLinkUITests: XCTestCase {
    func testLinksSeveralTasksAndOpensEachThread() throws {
        let value = try fixture("TaskLinkFixture")
        let conversationID = try XCTUnwrap(value["conversationID"])
        let app = try pairMac(value)
        app.openBot(conversationID)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = springboard.buttons.matching(NSPredicate(format: "label IN {'Allow', '允许'}")).firstMatch
        if allow.waitForExistence(timeout: 5) { allow.tap() }

        // Pick two tasks, then link them together.
        openTaskPicker(app)
        app.buttons["taskLink.task.task-1"].tap()
        app.buttons["taskLink.task.task-2"].tap()
        let confirm = app.buttons["taskLink.confirm"]
        XCTAssertTrue(confirm.label.contains("2"), "The button counts the picked tasks: \(confirm.label)")
        screenshot("task-link-picked")
        confirm.tap()

        let chip = app.buttons["remoteBot.threads"]
        XCTAssertTrue(chip.appears(within: 10))
        XCTAssertTrue(waitFor(chip, label: "关联任务 2"), "Both tasks are linked: \(chip.label)")
        screenshot("task-link-chip")

        // Each task opens in its own chat.
        chip.tap()
        let rows = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'taskThread.'"))
        XCTAssertTrue(rows.firstMatch.appears(within: 5))
        XCTAssertEqual(rows.count, 2)
        screenshot("task-thread-list")
        rows.matching(NSPredicate(format: "label CONTAINS '修复登录'")).firstMatch.tap()
        XCTAssertTrue(app.staticTexts["已开始：修复登录"].appears(within: 10), "The task's thread shows its own messages")
        let title = app.element("remoteBot.title")
        XCTAssertTrue(waitFor(title, label: "修复登录"), "The thread is titled by its task: \(title.label)")
        XCTAssertFalse(app.staticTexts["已开始：整理设置页"].exists, "Another task's messages stay in its own thread")
        screenshot("task-thread-chat")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        // Removing a task leaves the other linked.
        XCTAssertTrue(chip.appears(within: 5)); chip.tap()
        let second = rows.matching(NSPredicate(format: "label CONTAINS '整理设置页'")).firstMatch
        XCTAssertTrue(second.appears(within: 5))
        second.swipeLeft()
        app.buttons["取消关联"].tap()
        XCTAssertTrue(waitForCount(rows, 1), "One task stays linked")
        app.buttons["完成"].tap()
        XCTAssertTrue(waitFor(chip, label: "关联任务 1"), "The bar follows: \(chip.label)")

        // A linked task shows as such and can't be picked twice.
        openTaskPicker(app)
        let linked = app.buttons["taskLink.task.task-1"]
        XCTAssertTrue(linked.appears(within: 5))
        XCTAssertFalse(linked.isEnabled, "A linked task is not offered again")
        XCTAssertTrue(app.buttons["taskLink.task.task-2"].isEnabled, "A removed task can be linked again")
        screenshot("task-link-again")
    }

    private func openTaskPicker(_ app: XCUIApplication) {
        let add = app.buttons["remoteBot.add"]
        XCTAssertTrue(add.appears(within: 10)); add.tap()
        app.buttons["关联任务"].firstMatch.tap()
        XCTAssertTrue(app.buttons["taskLink.task.task-1"].appears(within: 5))
    }
}
