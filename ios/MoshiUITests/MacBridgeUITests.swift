import XCTest

@MainActor final class MacBridgeUITests: XCTestCase {
    func testPairSyncTerminalAndForegroundRestore() throws {
        let value = try fixture("BridgeFixture")
        let app = try pairMac(value)
        let task = app.openFixtureSession()
        XCTAssertFalse(app.buttons["home.server.aurora"].exists)
        XCTAssertTrue(app.element("liveTerminal").appears(within: 10))
        XCTAssertTrue(app.staticTexts["terminal.status"].wait(for: \.label, toEqual: "已连接 · SSH", timeout: 10))
        app.buttons["terminal.key.Ctrl-C"].tap()
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(app.staticTexts["terminal.status"].wait(for: \.label, toEqual: "已连接 · SSH", timeout: 15))
        defer { XCUIDevice.shared.orientation = .portrait }
        XCUIDevice.shared.orientation = .landscapeLeft
        waitUntil { app.frame.width > app.frame.height && app.buttons["terminal.key.Ctrl-C"].isHittable }
        XCUIDevice.shared.orientation = .portrait
        screenshot("native-live-terminal")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(task.appears(within: 5))
    }
}
