import XCTest

/// Runs only with the Mac comparison test's fake permission prompts (ChatApprovalFixture).
@MainActor final class SessionChatApprovalUITests: XCTestCase {
    func testVerifiedPromptsAreAnsweredInChatAndOthersGoBackToTerminal() throws {
        let value = try fixture("ChatApprovalFixture")
        let app = try pairMac(value)
        app.openFixtureSession()

        let detail = app.staticTexts["approval.detail"]
        XCTAssertTrue(detail.appears(within: 10))
        XCTAssertEqual(detail.label, "$ rm -rf build")
        let collapse = app.buttons["approval.collapse"]
        collapse.tap()
        waitUntil { !detail.exists && !app.buttons["approval.deny"].exists }
        XCTAssertTrue(app.element("approval.card").exists)
        collapse.tap()
        XCTAssertTrue(detail.appears())
        screenshot("chat-approval-command")
        app.buttons["approval.deny"].tap()
        let diff = app.buttons["approval.diff./repo/App.swift"]
        XCTAssertTrue(diff.appears())
        XCTAssertEqual(diff.label, "/repo/App.swift")
        app.buttons["approval.allow"].tap()
        waitUntil { detail.exists && detail.label == "$ npm test" }
        app.buttons["approval.decision.2"].tap()

        let first = app.buttons["approval.option.option-0"]
        let submit = app.buttons["approval.submit"]
        XCTAssertTrue(first.appears())
        first.tap()
        app.buttons["approval.option.option-2"].tap()
        submit.tap()
        waitUntil { !app.buttons["approval.option.option-2"].exists }
        app.buttons["approval.option.option-1"].tap()
        app.buttons["approval.previous"].tap()
        XCTAssertTrue(first.isSelected)
        submit.tap()
        XCTAssertTrue(app.buttons["approval.option.option-1"].isSelected)
        submit.tap()

        // The last prompt only supports a terminal handoff.
        waitUntil { detail.exists && detail.label == "$ curl example.invalid" }
        XCTAssertFalse(app.buttons["approval.allow"].exists); XCTAssertFalse(app.buttons["approval.deny"].exists)
        XCTAssertTrue(app.buttons["sessionChat.waiting.terminal"].exists)
        screenshot("chat-approval-terminal-only")
    }
}
