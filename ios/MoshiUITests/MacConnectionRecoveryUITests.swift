import XCTest

@MainActor final class MacConnectionRecoveryUITests: XCTestCase {
    func testReconnectUsingSavedPairing() async throws {
        let value = try fixture("ConnectionRecoveryFixture")
        let app = try pairMac(value, expectConnection: false)
        let reconnect = app.buttons["reconnectMac"]
        XCTAssertTrue(reconnect.appears(within: 15))
        XCTAssertTrue(app.staticTexts["macConnectionStatus"].wait(for: \.label, toEqual: "连接中断", timeout: 15))
        app.swipeDown()
        XCTAssertEqual(reconnect.label, "重新连接")
        let error = app.staticTexts["macConnectionError"]
        XCTAssertTrue(error.exists); XCTAssertTrue(error.isHittable)
        XCTAssertTrue(error.label.contains("手机连接"))
        XCTAssertFalse(app.buttons["scanMacPairingQR"].exists)
        screenshot("connection-offline-reconnect")

        app.buttons["完成"].tap()
        XCTAssertTrue(app.buttons["system.connection"].appears(within: 5))
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "无法连接 Mac")).count, 0,
                       "设置页不应直接展示连接错误详情")
        app.buttons["Bot"].tap()
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "无法连接 Mac")).count, 0,
                       "Bot 首页不应直接展示连接错误详情")
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Network.NWError")).count, 0,
                       "Bot 首页不应重复展示底层网络错误")
        app.tabBars.buttons["System"].tap()
        app.buttons["system.connection"].tap()
        XCTAssertTrue(error.appears(within: 5), "连接错误应保留在“连接与同步”页面")

        let (_, response) = try await URLSession.shared.data(from: XCTUnwrap(URL(string: XCTUnwrap(value["recoverURL"]))))
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        reconnect.tap()
        XCTAssertTrue(app.staticTexts["macConnectionStatus"].wait(for: \.label, toEqual: "已连接", timeout: 15))
        XCTAssertFalse(error.exists)
        XCTAssertEqual(reconnect.label, "立即同步")
        screenshot("connection-restored")
    }
}
