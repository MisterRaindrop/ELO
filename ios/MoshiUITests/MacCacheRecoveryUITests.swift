import XCTest

@MainActor final class MacCacheRecoveryUITests: XCTestCase {
    @MainActor override func tearDown() async throws {
        if let testRun, testRun.failureCount > 0 {
            print(XCUIApplication().debugDescription)
            screenshot("cache-repair-failure")
        }
    }
    func testExplicitRepairPreservesBackupAndNewDraftOnRelaunch() throws {
        let value = try fixture("CacheFixture")
        let app = try pairMac(value, reduceAnimations: true)
        app.tabBars.buttons["Task"].tap()
        XCTAssertTrue(app.buttons["home.server.h"].appears(within: 10))
        app.terminate()
        app.launchArguments.removeAll { $0 == "--reset-preview" }
        app.launchArguments.append("--restore-ui-test-connection")
        app.launchEnvironment["MOSHI_UI_CACHE_DAMAGE"] = try XCTUnwrap(value["marker"])
        app.launch()
        XCTAssertTrue(app.buttons["home.server.h"].appears(within: 20), "Live snapshot must remain available despite damaged cache")
        XCTAssertFalse(app.buttons["home.server.aurora"].exists)
        // A preference changed after the damage was found must survive the repair.
        app.tabBars.buttons["System"].tap()
        app.buttons["my.appearance"].tap()
        XCTAssertTrue(app.buttons["theme.dark"].appears(within: 5)); app.buttons["theme.dark"].tap()
        app.navigationBars.buttons.element(boundBy: 0).tap()
        reveal(app.buttons["settings.storage"], app)
        app.buttons["settings.storage"].tap()
        let repair = app.buttons["cache.repair"]
        XCTAssertTrue(repair.appears(within: 5))
        repair.tap()
        if app.buttons["取消"].exists { app.buttons["取消"].tap() }
        else { app.otherElements["PopoverDismissRegion"].tap() }
        XCTAssertTrue(repair.exists); XCTAssertFalse(app.buttons["cache.backup.0"].exists)
        repair.tap(); app.buttons["cache.confirmRepair"].firstMatch.tap()
        XCTAssertTrue(app.element("cache.result").appears(within: 15))
        XCTAssertFalse(repair.exists)
        XCTAssertTrue(app.buttons["cache.backup.0"].exists)
        screenshot("repaired-native-phone-cache")
        app.terminate(); app.launchEnvironment.removeValue(forKey: "MOSHI_UI_CACHE_DAMAGE"); app.launch()
        XCTAssertTrue(app.tabBars.buttons["System"].appears(within: 20))
        app.tabBars.buttons["System"].tap()
        app.buttons["my.appearance"].tap()
        XCTAssertTrue(app.buttons["theme.dark"].appears(within: 5)); XCTAssertTrue(app.buttons["theme.dark"].isSelected)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        reveal(app.buttons["settings.storage"], app)
        app.buttons["settings.storage"].tap()
        XCTAssertTrue(app.buttons["cache.backup.0"].appears(within: 5))
        XCTAssertFalse(repair.exists)
        XCTAssertTrue(app.staticTexts["手机存储正常"].exists)
    }
}
