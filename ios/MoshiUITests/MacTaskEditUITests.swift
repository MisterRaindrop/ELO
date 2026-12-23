import XCTest

@MainActor final class MacTaskEditUITests: XCTestCase {
    @MainActor override func tearDown() async throws {
        if let testRun, testRun.failureCount > 0 {
            print(XCUIApplication().debugDescription)
            screenshot("task-edit-failure")
        }
    }
    func testConflictReloadAndLostReplyRecovery() throws {
        let value = try fixture("TaskEditFixture")
        let app = try pairMac(value, reduceAnimations: true)
        app.openTaskBoard("existing-host")
        let task = app.buttons["board.task.task-1"]
        XCTAssertTrue(task.appears(within: 20)); task.press(forDuration: 1); app.buttons["修改任务"].tap()
        replace(app.element("remoteTaskTitle"), with: "Phone draft")
        app.buttons["saveRemoteTask"].tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "其他位置修改")).firstMatch.appears(within: 10))
        XCTAssertEqual(app.element("remoteTaskTitle").value as? String, "Phone draft")
        screenshot("native-task-conflict-preserves-input")
        app.buttons["reloadTaskEdit"].tap(); app.alerts.buttons["取消"].tap()
        XCTAssertEqual(app.element("remoteTaskTitle").value as? String, "Phone draft")
        app.buttons["reloadTaskEdit"].tap(); app.alerts.buttons["载入"].tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "模拟刷新失败")).firstMatch.appears(within: 10))
        XCTAssertEqual(app.element("remoteTaskTitle").value as? String, "Phone draft")
        app.buttons["reloadTaskEdit"].tap(); app.alerts.buttons["载入"].tap()
        let loaded = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "Mac changed"), object: app.element("remoteTaskTitle"))
        XCTAssertEqual(XCTWaiter.wait(for: [loaded], timeout: 10), .completed)
        XCTAssertEqual(app.element("remoteTaskNote").value as? String, "Mac note")
        replace(app.element("remoteTaskTitle"), with: "Phone final")
        app.buttons["saveRemoteTask"].tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "模拟保存已完成")).firstMatch.appears(within: 10))
        XCTAssertEqual(app.element("remoteTaskTitle").value as? String, "Phone final")
        app.buttons["saveRemoteTask"].tap()
        XCTAssertTrue(app.buttons["saveRemoteTask"].waitForNonExistence(timeout: 10))
        XCTAssertTrue(task.label.contains("Phone final")); screenshot("native-task-edit-confirmed")
    }
}
