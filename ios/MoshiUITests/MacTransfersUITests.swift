import XCTest

@MainActor final class MacTransfersUITests: XCTestCase {
    @MainActor override func tearDown() async throws {
        if let testRun, testRun.failureCount > 0 {
            print(XCUIApplication().debugDescription)
            screenshot("transfer-failure")
        }
    }
    func testSystemFilePickerAndSaveToFilesRoundTrip() throws {
        let value = try fixture("TransfersFixture")
        let folder = try XCTUnwrap(value["folder"])
        let app = try pairMac(value, environment: ["MOSHI_UI_TRANSFER_FIXTURE": folder], reduceAnimations: true)
        app.buttons["system.hosts"].tap()
        app.staticTexts["临时主机"].tap()
        revealTransfer(app.buttons["hostFiles"], app); app.buttons["hostFiles"].tap()
        let upload = app.buttons["filesUpload"]
        XCTAssertTrue(upload.appears(within: 10)); upload.tap(); app.buttons["上传文件"].tap()
        tapSystem(["取消", "Cancel"], app)
        XCTAssertFalse(app.buttons["file.phone-upload.bin"].exists)
        upload.tap(); app.buttons["上传文件"].tap(); enterFolder(folder, app); tapSystem(["phone-upload.bin", "phone-upload"], app)
        let uploaded = app.buttons["file.phone-upload.bin"]
        XCTAssertTrue(uploaded.appears(within: 15))
        XCTAssertTrue(app.staticTexts["已上传 phone-upload.bin"].exists)
        upload.tap(); app.buttons["上传文件"].tap(); selectFile("phone-upload", folder: folder, app)
        let failedUpload = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "上传未确认完成")).firstMatch
        XCTAssertTrue(failedUpload.appears(within: 15))
        download("server-download.bin", app)
        let share = app.buttons["filesShareDownload"]
        XCTAssertTrue(share.appears(within: 15)); XCTAssertTrue(share.label.contains("server-download.bin"))
        download("broken-download.bin", app)
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Temporary download failure")).firstMatch.appears(within: 15))
        XCTAssertTrue(share.exists); XCTAssertTrue(share.label.contains("server-download.bin"))
        XCTAssertFalse(app.staticTexts["下载完成，可保存到“文件”或分享。"].exists)
        share.tap(); tapSystem(["存储到“文件”", "存储到文件", "保存到“文件”", "保存到文件", "Save to Files"], app)
        enterFolder(folder, app)
        tapSystem(["存储", "保存", "Save"], app)
        XCTAssertTrue(upload.appears(within: 10))
        app.buttons["file.incoming"].tap()
        XCTAssertTrue(app.buttons["filesParent"].appears(within: 10))
        upload.tap(); app.buttons["上传文件"].tap(); selectFile("server-download", folder: folder, app)
        XCTAssertTrue(app.buttons["file.server-download.bin"].appears(within: 15))
        XCTAssertTrue(app.staticTexts["已上传 server-download.bin"].exists)
        app.buttons["filesParent"].tap()
        uploadFolder("phone-folder", in: folder, app)
        XCTAssertTrue(app.buttons["file.phone-folder"].appears(within: 20))
        let remoteFolder = app.buttons["file.server-folder"]; revealTransfer(remoteFolder, app); remoteFolder.press(forDuration: 1)
        app.buttons["下载文件夹"].firstMatch.tap()
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "server-folder"), object: share)], timeout: 20), .completed)
        share.tap(); tapSystem(["存储到“文件”", "存储到文件", "保存到“文件”", "保存到文件", "Save to Files"], app)
        enterFolder(folder, app); tapSystem(["存储", "保存", "Save"], app)
        XCTAssertTrue(upload.appears(within: 10))
        let incoming = app.buttons["file.incoming"]; revealTransfer(incoming, app); incoming.tap()
        uploadFolder("server-folder", in: folder, app)
        XCTAssertTrue(app.buttons["file.server-folder"].appears(within: 20))
        XCTAssertTrue(app.staticTexts["已上传 server-folder"].exists)
        app.buttons["filesParent"].tap()
        for name in ["slow-download.bin", "slow-folder"] {
            if name == "slow-folder" {
                let folderRow = app.buttons["file.slow-folder"]; revealTransfer(folderRow, app); folderRow.press(forDuration: 1)
                app.buttons["下载文件夹"].firstMatch.tap()
            } else { download(name, app) }
            cancelTransfer(app)
            XCTAssertTrue(app.staticTexts["已取消下载。"].exists)
            XCTAssertTrue(share.label.contains("server-folder"), "Cancelling must preserve the previous successful download")
            app.buttons["filesLoad"].tap(); waitReady(upload)
        }
        // Leaving the page also cancels the phone's pending network task.
        download("slow-download.bin", app)
        XCTAssertTrue(app.buttons["filesCancelTransfer"].appears(within: 10))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let hostFiles = app.buttons["hostFiles"]; revealTransfer(hostFiles, app); hostFiles.tap()
        waitReady(app.buttons["filesUpload"])
        XCTAssertFalse(app.buttons["filesCancelTransfer"].exists)
        let target = app.buttons["file.cancel-target"]; revealTransfer(target, app); target.tap()
        waitReady(upload)
        upload.tap(); app.buttons["上传文件"].tap(); selectFile("phone-upload", folder: folder, app)
        cancelTransfer(app)
        XCTAssertTrue(app.staticTexts["已取消等待上传结果。Mac 可能已完成上传，请刷新目录确认。"].exists)
        XCTAssertFalse(app.staticTexts["已上传 phone-upload.bin"].exists)
        app.buttons["filesLoad"].tap(); waitReady(upload)
        screenshot("native-transfer-cancel-and-refresh")
    }
    private func cancelTransfer(_ app: XCUIApplication) {
        let cancel = app.buttons["filesCancelTransfer"]
        XCTAssertTrue(cancel.appears(within: 10)); revealTransfer(cancel, app); cancel.tap()
        XCTAssertTrue(cancel.waitForNonExistence(timeout: 10))
        waitReady(app.buttons["filesUpload"])
    }
    private func waitReady(_ button: XCUIElement) {
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == true AND enabled == true"), object: button)], timeout: 15), .completed)
    }
    private func uploadFolder(_ name: String, in folder: String, _ app: XCUIApplication) {
        app.buttons["filesUpload"].tap(); app.buttons["上传文件夹"].firstMatch.tap()
        enterFolder(folder, app); tapSystem([name], app)
        tapSystem(["打开", "Open"], app)
    }
    private func selectFile(_ name: String, folder: String, _ app: XCUIApplication) {
        if systemElement([name, name + ".bin"], app) == nil { enterFolder(folder, app) }
        tapSystem([name, name + ".bin"], app)
    }
    private func enterFolder(_ folder: String, _ app: XCUIApplication) {
        if app.navigationBars[folder].exists || app.buttons[folder + ", 操作菜单"].exists { return }
        if systemElement([folder], app) == nil {
            if let browse = systemElement(["浏览", "Browse"], app) { browse.tap() }
            tapSystem(["我的 iPhone", "我的iPhone", "On My iPhone"], app)
            // Files may still show the old display name after an upgrade.
            tapSystem(["ELO Dev", "ELO", "Moshi Dev", "Moshi"], app)
        }
        tapSystem([folder], app)
    }
    private func systemElement(_ names: [String], _ app: XCUIApplication) -> XCUIElement? {
        let predicates = names.flatMap { [NSPredicate(format: "label == %@", $0), NSPredicate(format: "label BEGINSWITH %@", $0 + ","), NSPredicate(format: "label BEGINSWITH %@", $0 + "，")] }
        let predicate = NSCompoundPredicate(orPredicateWithSubpredicates: predicates)
        for query in [app.buttons, app.cells, app.staticTexts] {
            if let item = query.matching(predicate).allElementsBoundByIndex.first(where: { $0.exists && $0.isHittable }) { return item }
        }
        return nil

    }
    private func tapSystem(_ names: [String], _ app: XCUIApplication) {
        let found = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in MainActor.assumeIsolated { self.systemElement(names, app) != nil } }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [found], timeout: 10), .completed, names.joined(separator: ", "))
        // The folder title arrives after the picker animation on iOS 26.
        // It opens a path menu, so do not tap it as though it were a folder row.
        if names.count == 1, app.buttons[names[0] + ", 操作菜单"].exists { return }
        systemElement(names, app)?.tap()
    }
    private func download(_ name: String, _ app: XCUIApplication) {
        let file = app.buttons["file.\(name)"]; revealTransfer(file, app); file.press(forDuration: 1)
        app.buttons["下载文件"].tap()
    }
    private func revealTransfer(_ target: XCUIElement, _ app: XCUIApplication) {
        // Keep long presses away from the sheet edge, where they open the normal preview.
        reveal(target, app, bottomInset: 150)
    }
}
