import XCTest

/// A photo added to the library just now is offered next to the terminal
/// input; tapping it, or picking it from 添加图片, uploads it and shows a
/// thumbnail above the draft. The paths are typed only when the draft is sent.
@MainActor final class TerminalImageUITests: XCTestCase {
    func testRecentPhotoIsOfferedAndAttached() throws {
        let value = try fixture("TerminalImageFixture")
        let app = try pairMac(value)
        app.openFixtureSession()
        XCTAssertTrue(app.staticTexts["terminal.status"].wait(for: \.label, toEqual: "已连接 · SSH", timeout: 10))

        // First use: 添加图片 asks for photo access, then lists recent photos.
        let draft = app.textViews["terminal.draft"]
        app.buttons["terminal.toolbar.more"].tap()
        app.buttons["添加图片"].tap()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = springboard.buttons.matching(NSPredicate(format: "label IN {'Allow Full Access', '允许完全访问'}")).firstMatch
        XCTAssertTrue(allow.appears(within: 10), "Photo access is asked on first use"); allow.tap()
        let cells = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'recentPhoto.' AND NOT (identifier IN {'recentPhoto.suggestion', 'recentPhoto.dismiss', 'recentPhoto.library'})"))
        XCTAssertTrue(cells.element(boundBy: 1).appears(within: 10))
        screenshot("recent-photo-sheet")
        // The older of the two photos; the newest is left for the suggestion.
        cells.element(boundBy: 1).tap()
        XCTAssertTrue(app.otherElements["terminal.image.0"].appears(within: 20), "The picked image shows as a thumbnail")
        XCTAssertFalse(((draft.value as? String) ?? "").contains("/tmp/"), "The draft keeps no path: \(draft.value ?? "")")

        // Coming back to the app offers the newest photo once.
        XCUIDevice.shared.press(.home); app.activate()
        let suggestion = app.buttons["recentPhoto.suggestion"]
        XCTAssertTrue(suggestion.appears(within: 10), "A fresh photo is offered beside the input")
        screenshot("recent-photo-suggestion")
        suggestion.tap()
        XCTAssertTrue(app.otherElements["terminal.image.1"].appears(within: 20), "The offered photo joins the thumbnails")
        XCTAssertFalse(suggestion.exists, "The offer goes away once used")
        XCUIDevice.shared.press(.home); app.activate()
        XCTAssertFalse(suggestion.waitForExistence(timeout: 3), "A used photo is not offered again")
        screenshot("recent-photo-attached")

        // Sending types both paths, then the words, into the terminal.
        draft.tap(); draft.typeText("看看这两张")
        app.buttons["terminal.send"].tap()
        XCTAssertTrue(app.otherElements["terminal.image.0"].waitForNonExistence(timeout: 10), "Sent images leave the draft")
    }
}
