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
        screenshot("chat-approval-command")
        app.buttons["approval.deny"].tap()
        waitUntil { detail.exists && detail.label == "/repo/App.swift" }
        app.buttons["approval.allow"].tap()
        // The third prompt is not one Moshi can answer: no in-chat buttons, only the way back to the terminal.
        waitUntil { detail.exists && detail.label == "$ curl example.invalid" }
        XCTAssertFalse(app.buttons["approval.allow"].exists); XCTAssertFalse(app.buttons["approval.deny"].exists)
        XCTAssertTrue(app.buttons["sessionChat.waiting.terminal"].exists)
        screenshot("chat-approval-terminal-only")
    }
}
