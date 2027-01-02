import XCTest

/// The whole chain with nothing faked: this phone, the relay, the desktop app and a Linux host.
/// tests/lab starts the other end and breaks it on request; without it these are skipped.
@MainActor final class LabJourneyUITests: XCTestCase {
    private var control = ""
    private var log = ""

    @MainActor override func tearDown() async throws {
        if let testRun, testRun.failureCount > 0 {
            print(XCUIApplication().debugDescription)
            screenshot("lab-journey-failure")
        }
    }

    /// The Mac loses the host for a moment while the phone still reaches the Mac.
    func testTerminalComesBackAfterTheMacLosesTheHost() throws {
        let app = try openLabSession()
        try sendAndConfirm("before", app)
        try step("cut host")
        try step("heal host")
        waitConnected(app)
        try sendAndConfirm("after", app)
    }

    /// The phone loses the relay: a tunnel, a lift, a change of network.
    func testTerminalComesBackAfterThePhoneLosesTheNetwork() throws {
        let app = try openLabSession()
        try sendAndConfirm("before", app)
        try step("cut phone")
        waitUntil(timeout: 40) { !self.isConnected(app) }
        screenshot("lab-phone-offline")
        try step("heal phone")
        waitConnected(app)
        try sendAndConfirm("after", app)
    }

    /// The app on the Mac is quit and opened again. Nobody touches the phone.
    func testTerminalComesBackAfterTheDesktopAppRestarts() throws {
        let app = try openLabSession()
        try sendAndConfirm("before", app)
        try step("restart desktop")
        waitConnected(app)
        Thread.sleep(forTimeInterval: 5) // The next test is about what happens in these seconds.
        try sendAndConfirm("after", app)
    }

    /// The same restart while somebody is in the middle of a line.
    func testKeepsWritingWhileTheDesktopAppRestarts() throws {
        let app = try openLabSession()
        let draft = app.textViews["terminal.draft"]
        XCTAssertTrue(draft.appears(within: 10))
        draft.tap()
        draft.typeText("echo bef")
        try step("restart desktop")
        waitConnected(app)
        Thread.sleep(forTimeInterval: 5)
        screenshot("lab-writing-after-restart")
        XCTAssertEqual(draft.value as? String, "echo bef")
        XCTAssertTrue(app.keyboards.firstMatch.exists, "The keyboard closed while somebody was writing")
        draft.typeText("ore >> \(log)")
        app.buttons["terminal.send"].tap()
        try step("ran before")
    }

    /// An agent on the Mac wants to change a file. The person is away and decides on the phone.
    func testDecidesForAnAgentAndKeepsTalking() throws {
        let lab = try fixture("LabFixture")
        control = try XCTUnwrap(lab["control"])
        let app = try pairMac(lab, reduceAnimations: true)
        openRow(try XCTUnwrap(lab["session"]), app)

        let allow = app.buttons["approval.allow"]
        XCTAssertTrue(allow.appears(within: 30))
        screenshot("lab-agent-asks")
        try step("still unchanged")
        allow.tap()
        try step("changed")
        XCTAssertTrue(app.textViews["改完了。"].appears(within: 20))

        let draft = app.element("remoteChat.input")
        draft.tap()
        draft.typeText("再来一次")
        app.buttons["remoteChat.send"].tap()
        let deny = app.buttons["approval.deny"]
        XCTAssertTrue(deny.appears(within: 30))
        deny.tap()
        XCTAssertTrue(app.textViews["好的，不改。"].appears(within: 20))
        try step("changed")
        screenshot("lab-agent-answered")
    }

    private func openLabSession() throws -> XCUIApplication {
        let lab = try fixture("LabFixture")
        control = try XCTUnwrap(lab["control"])
        log = try XCTUnwrap(lab["log"])
        let app = try pairMac(lab, reduceAnimations: true)
        openSession(try XCTUnwrap(lab["session"]), app)
        return app
    }

    private func openSession(_ id: String, _ app: XCUIApplication) {
        openRow(id, app)
        XCTAssertTrue(app.element("liveTerminal").appears(within: 20))
        waitConnected(app)
    }

    private func openRow(_ id: String, _ app: XCUIApplication) {
        let archive = app.buttons["workHome.archivedEntry"]
        let session = app.descendants(matching: .any).matching(NSPredicate(format: "identifier ENDSWITH %@", id)).firstMatch
        waitUntil(timeout: 30) { session.exists || archive.exists }
        // An idle shell is not in the inbox; the app files it under the archive.
        if !session.appears(within: 5) { archive.tap() }
        XCTAssertTrue(session.appears(within: 30))
        session.tap()
    }

    /// Typed on the phone, then looked for on the host itself.
    private func sendAndConfirm(_ word: String, _ app: XCUIApplication) throws {
        let draft = app.textViews["terminal.draft"]
        XCTAssertTrue(draft.appears(within: 10))
        draft.tap()
        draft.typeText("echo \(word) >> \(log)")
        let send = app.buttons["terminal.send"]
        waitUntil(timeout: 30) { send.isEnabled }
        send.tap()
        try step("ran \(word)")
    }

    private func isConnected(_ app: XCUIApplication) -> Bool {
        let status = app.staticTexts["terminal.status"]
        return status.exists && status.label.hasPrefix("已连接")
    }

    private func waitConnected(_ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        waitUntil(timeout: 90, file: file, line: line) { self.isConnected(app) }
    }

    /// Waits without async: a failure stops a synchronous test at once, while an async one runs on
    /// with every later tap silently doing nothing.
    private func step(_ name: String) throws {
        var url = try XCTUnwrap(URL(string: control))
        url.append(path: name)
        let answered = expectation(description: name)
        URLSession.shared.dataTask(with: URLRequest(url: url, timeoutInterval: 120)) { body, response, error in
            let text = body.map { String(decoding: $0, as: UTF8.self) } ?? "\(String(describing: error))"
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, text)
            answered.fulfill()
        }.resume()
        wait(for: [answered], timeout: 125)
    }
}
