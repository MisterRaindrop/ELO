import XCTest

@MainActor final class MacSessionsUITests: XCTestCase {
    @MainActor override func tearDown() async throws {
        if let testRun, testRun.failureCount > 0 {
            print(XCUIApplication().debugDescription)
            screenshot("sessions-failure")
        }
    }
    func testCreateOpenAndRemoveConnections() throws {
        let value = try fixture("SessionsFixture")
        let app = try pairMac(value, reduceAnimations: true)
        app.buttons["system.hosts"].tap()
        openHost(app)
        let existing = app.buttons["tmux.existing-session"]
        XCTAssertTrue(existing.appears(within: 10)); existing.tap(); checkTerminalAndReturn(app)

        app.buttons["newTmux"].tap()
        XCTAssertFalse(app.buttons["createSession"].isEnabled)
        let name = app.textFields["sessionName"]; name.tap(); name.typeText("phone-created")
        let directory = app.textFields["sessionDirectory"]; directory.tap(); directory.typeText(try XCTUnwrap(value["directory"]))
        app.buttons["createSession"].tap(); checkTerminalAndReturn(app)

        app.buttons["newShell"].tap(); checkTerminalAndReturn(app)
        let connection = app.buttons["session.manual:existing-host:session-1"]
        reveal(connection, app); connection.swipeLeft(); app.buttons["移除"].tap()
        confirmSheet("移除连接", app)
        XCTAssertTrue(connection.waitForNonExistence(timeout: 10))
        XCTAssertTrue(existing.exists, "Removing a connection keeps the remote tmux session")
        screenshot("native-session-management")
    }
    private func openHost(_ app: XCUIApplication) {
        let host = app.staticTexts["临时主机"]
        XCTAssertTrue(host.appears(within: 10)); reveal(host, app); host.tap()
        XCTAssertTrue(app.buttons["newTmux"].appears(within: 10))
    }
    private func checkTerminalAndReturn(_ app: XCUIApplication) {
        XCTAssertTrue(app.element("liveTerminal").appears(within: 10))
        XCTAssertTrue(app.staticTexts["terminal.status"].wait(for: \.label, toEqual: "已连接 · SSH", timeout: 10))
        app.buttons["terminal.key.Ctrl-C"].tap()
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.buttons["newTmux"].appears(within: 10))
    }
}
