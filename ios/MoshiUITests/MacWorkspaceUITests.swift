import XCTest

@MainActor final class MacWorkspaceUITests: XCTestCase {
    @MainActor override func tearDown() async throws {
        if let testRun, testRun.failureCount > 0 {
            print(XCUIApplication().debugDescription)
            screenshot("workspace-failure")
        }
    }
    func testPersistedWorkspaceEditsFromNativePhone() throws {
        let value = try fixture("WorkspaceFixture")
        let app = try pairMac(value, reduceAnimations: true)
        app.openTaskBoard("existing-host")

        // Create, rename, and move a dynamic list in the production board store.
        XCTAssertTrue(app.buttons["chooseStage"].appears(within: 5))
        app.buttons["chooseStage"].tap(); app.buttons["manageStages"].tap(); app.buttons["newStage"].tap()
        app.alerts.textFields.firstMatch.typeText("UI inbox"); app.alerts.buttons["保存"].tap()
        let stage = element("manageStage.custom-stage-1", app)
        reveal(stage, app); app.buttons["renameStage.custom-stage-1"].tap()
        replace(app.alerts.textFields.firstMatch, with: "UI renamed"); app.alerts.buttons["保存"].tap()
        stage.press(forDuration: 1); app.buttons["移到最前"].tap()
        XCTAssertTrue(app.buttons["移到最前"].waitForNonExistence(timeout: 5))
        waitUntil { stage.isHittable }
        stage.press(forDuration: 1); app.buttons["移到最后"].tap()
        XCTAssertTrue(app.buttons["移到最后"].waitForNonExistence(timeout: 5))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let choose = app.buttons["stage.custom-stage-1"]; reveal(choose, app); choose.tap()
        XCTAssertTrue(app.navigationBars["选择列表"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["chooseStage"].label.contains("UI renamed"))

        app.buttons["board.newTask"].tap()
        replace(app.element("remoteTaskTitle"), with: "  UI task  ")
        app.buttons["saveRemoteTask"].tap()
        let retry = app.buttons["saveRemoteTask"]
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "模拟创建已完成")).firstMatch.appears(within: 10))
        XCTAssertEqual(retry.label, "重试确认")
        XCTAssertFalse(app.element("remoteTaskTitle").isEnabled)
        screenshot("pending-task-recovery")
        // Relaunch with the same temporary pairing and real persisted cache.
        app.terminate()
        app.launchArguments.removeAll { $0 == "--reset-preview" }
        app.launchArguments.append("--restore-ui-test-connection")
        app.launch()
        app.openTaskBoard("existing-host")
        app.buttons["board.newTask"].tap()
        XCTAssertEqual(app.element("remoteTaskTitle").value as? String, "UI task")
        XCTAssertEqual(retry.label, "重试确认"); retry.tap()
        let task = app.buttons["board.task.task-1"]
        XCTAssertTrue(task.appears(within: 10))
        XCTAssertFalse(app.buttons["saveRemoteTask"].exists, "Creating a task with padded whitespace must finish without a misleading retry")
        XCTAssertTrue(task.label.contains("UI task"))
        task.press(forDuration: 1); app.buttons["修改任务"].tap()
        replace(app.element("remoteTaskTitle"), with: "UI task revised")
        replace(app.element("remoteTaskNote"), with: "Written on iPhone")
        replace(app.element("remoteTaskRepo"), with: "/temporary/ui-repo")
        app.switches["remoteTaskCompleted"].coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
        XCTAssertEqual(app.switches["remoteTaskCompleted"].value as? String, "1")
        let sessionPicker = app.buttons["remoteTaskSession"]; reveal(sessionPicker, app); sessionPicker.tap()
        app.buttons["UI Mac A · UI session A"].tap()
        app.buttons["saveRemoteTask"].tap()
        XCTAssertTrue(task.appears(within: 10))
        task.press(forDuration: 1); app.buttons["聚焦"].tap(); app.buttons["★ 仅看聚焦"].tap()
        XCTAssertTrue(task.exists); app.buttons["★ 仅看聚焦"].tap()

        app.buttons["board.newTask"].tap(); replace(app.element("remoteTaskTitle"), with: "UI delete me"); app.buttons["saveRemoteTask"].tap()
        let removedTask = app.buttons["board.task.task-2"]
        XCTAssertTrue(removedTask.appears(within: 10)); removedTask.press(forDuration: 1); app.buttons["删除任务"].tap()
        confirmSheet("删除任务", app)
        XCTAssertTrue(removedTask.waitForNonExistence(timeout: 10))

        app.buttons["chooseStage"].tap(); app.buttons["manageStages"].tap()
        reveal(stage, app); stage.swipeLeft(); app.buttons["删除"].tap(); confirmSheet("删除列表", app)
        XCTAssertTrue(stage.waitForNonExistence(timeout: 10))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let uncategorized = app.buttons["stage.unclassified"]; reveal(uncategorized, app); uncategorized.tap()
        XCTAssertTrue(task.appears(within: 10))

        // Native host edit, host ordering, session ordering, add and remove.
        app.tabBars.buttons["System"].tap()
        app.buttons["system.hosts"].tap()
        let ordering = app.buttons["主机排序"]; reveal(ordering, app); ordering.tap()
        let hostA = element("order.existing-host", app); let hostB = element("order.other-host", app)
        hostA.press(forDuration: 1); app.buttons["下移"].tap()
        let reordered = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in MainActor.assumeIsolated { hostB.frame.minY < hostA.frame.minY } }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [reordered], timeout: 5), .completed)
        app.buttons["hostOrderDone"].tap()
        let openHost = app.staticTexts["UI Mac A"]; reveal(openHost, app); openHost.tap()
        let sessionOrder = app.buttons["orderSessions"]; reveal(sessionOrder, app); sessionOrder.tap()
        let firstSession = element("order.manual:existing-host:session-1", app)
        let secondSession = element("order.manual:existing-host:session-2", app)
        firstSession.press(forDuration: 1); app.buttons["下移"].tap()
        let sessionsReordered = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in MainActor.assumeIsolated { secondSession.frame.minY < firstSession.frame.minY } }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [sessionsReordered], timeout: 5), .completed)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let editHost = app.buttons["editHost"]; reveal(editHost, app); editHost.tap()
        replace(app.element("hostName"), with: "UI Mac edited"); app.buttons["saveHost"].tap()
        XCTAssertTrue(app.staticTexts["UI Mac edited"].appears(within: 10))
        app.navigationBars.buttons["完成"].tap()
        let addHost = app.buttons["添加主机"]; reveal(addHost, app); addHost.tap()
        replace(app.element("hostName"), with: "UI temporary host")
        replace(app.element("hostAddress"), with: "ui-created.invalid")
        replace(app.element("hostUsername"), with: "test")
        app.buttons["saveHost"].tap()
        XCTAssertTrue(app.staticTexts["UI temporary host"].appears(within: 10))
        let deleteHost = app.buttons["删除主机"]; reveal(deleteHost, app); deleteHost.tap(); confirmSheet("删除主机", app)
        XCTAssertTrue(app.navigationBars["连接主机"].waitForNonExistence(timeout: 10))
        screenshot("persisted-native-workspace")
    }
    private func element(_ id: String, _ app: XCUIApplication) -> XCUIElement {
        // A Label exposes its decorative symbol and its actionable text with
        // the same identifier on iOS 26. Target the text, not the icon.
        if id.hasPrefix("order.") { return app.staticTexts[id] }
        return app.descendants(matching: .any).matching(identifier: id).firstMatch
    }
}
