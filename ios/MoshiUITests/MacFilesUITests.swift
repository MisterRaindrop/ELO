import XCTest

@MainActor final class MacFilesUITests: XCTestCase {
    @MainActor override func tearDown() async throws {
        if let testRun, testRun.failureCount > 0 {
            print(XCUIApplication().debugDescription)
            screenshot("files-failure")
        }
    }
    func testFilesAndGitFromTemporaryWorkspace() throws {
        let value = try fixture("FilesFixture")
        let repository = try XCTUnwrap(value["repository"])
        let app = try pairMac(value, reduceAnimations: true)
        app.buttons["system.hosts"].tap()
        let host = app.staticTexts["临时主机"]
        XCTAssertTrue(host.appears(within: 10)); host.tap()
        let files = app.buttons["hostFiles"]; reveal(files, app); files.tap()
        let binary = app.buttons["file.binary.bin"]
        XCTAssertTrue(binary.appears(within: 10)); binary.tap()
        let binaryMessage = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "二进制文件")).firstMatch
        XCTAssertTrue(binaryMessage.appears(within: 10))
        app.buttons["完成"].tap()

        app.buttons["file.repo"].tap()
        let textFile = app.buttons["file.hello 世界.txt"]
        XCTAssertTrue(textFile.appears(within: 10)); textFile.tap()
        assertContent("updated 世界", app); app.buttons["remoteDocumentDone"].tap()
        app.buttons["filesGit"].tap()
        let change = app.buttons["gitChange.hello 世界.txt"]
        XCTAssertTrue(change.appears(within: 10)); change.tap()
        assertDiff("+updated 世界", app); back(app)

        app.buttons["提交历史"].tap()
        app.buttons["gitHistoryBranch"].tap(); app.buttons["main"].tap()
        let initial = app.buttons["gitCommit.Initial phone fixture"]
        XCTAssertTrue(initial.appears(within: 10))
        XCTAssertFalse(app.buttons["gitCommit.Feature phone fixture"].exists)
        initial.tap()
        let commitFile = app.buttons["gitCommitFile.hello 世界.txt"]
        XCTAssertTrue(commitFile.appears(within: 10)); commitFile.tap()
        assertDiff("+first 世界", app); back(app); back(app)
        app.buttons["gitHistoryBranch"].tap(); app.buttons["feature"].tap()
        XCTAssertTrue(app.buttons["gitCommit.Feature phone fixture"].appears(within: 10))
        screenshot("native-files-git")

        // The fixture removes feature before this refresh reaches the real
        // Git service. Recover without closing the page or changing its path.
        app.buttons["gitLoad"].tap()
        let missingBranch = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "选定的 Git 分支已不存在")).firstMatch
        XCTAssertTrue(missingBranch.appears(within: 10))
        XCTAssertFalse(app.buttons["gitCommit.Feature phone fixture"].exists)
        let resetHistory = app.buttons["gitResetHistory"]
        XCTAssertTrue(resetHistory.appears(within: 5))
        resetHistory.tap()
        XCTAssertTrue(initial.appears(within: 10))
        XCTAssertFalse(missingBranch.exists); XCTAssertFalse(resetHistory.exists)
        XCTAssertEqual(app.textFields["gitPath"].value as? String, repository)
        XCTAssertFalse(app.buttons["gitCommit.Feature phone fixture"].exists)
        app.buttons["gitHistoryBranch"].tap(); app.buttons["main"].tap()
        XCTAssertTrue(initial.appears(within: 10))
        screenshot("git-deleted-branch-recovered")

        // A failed/new directory must not keep displaying the old repository.
        replace(app.textFields["gitPath"], with: repository + "/missing", app)
        app.buttons["gitLoad"].tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Git directory does not exist")).firstMatch.appears(within: 10))
        XCTAssertFalse(change.exists); XCTAssertFalse(initial.exists)
        replace(app.textFields["gitPath"], with: URL(fileURLWithPath: repository).deletingLastPathComponent().path, app)
        app.buttons["gitLoad"].tap()
        XCTAssertTrue(app.staticTexts["此目录不在 Git 仓库中。"].appears(within: 10))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(textFile.appears(within: 10), "Returning from Git preserves the browsed directory")
    }
    private func assertContent(_ text: String, _ app: XCUIApplication) {
        let content = app.scrollViews["remoteDocumentContent"].staticTexts[text]
        XCTAssertTrue(content.appears(within: 10))
    }
    private func assertDiff(_ line: String, _ app: XCUIApplication) {
        let text = app.staticTexts.matching(identifier: "gitDiffLine").matching(NSPredicate(format: "label == %@", line)).firstMatch
        XCTAssertTrue(text.appears(within: 10))
    }
    private func back(_ app: XCUIApplication) {
        app.navigationBars.buttons.element(boundBy: 0).tap()
    }
    private func replace(_ field: XCUIElement, with value: String, _ app: XCUIApplication) {
        XCTAssertTrue(field.appears(within: 5))
        app.buttons["gitClear"].tap(); field.tap(); field.typeText(value)
        XCTAssertEqual(field.value as? String, value)
    }
}
