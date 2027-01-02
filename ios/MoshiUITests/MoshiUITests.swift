import XCTest

@MainActor extension XCUIElement {
    /// Return immediately for elements already in the accessibility tree.
    /// XCTest's waitForExistence performs a retry even in that common case.
    func appears(within timeout: TimeInterval = 5) -> Bool {
        exists || waitForExistence(timeout: timeout)
    }
}

@MainActor extension XCTestCase {
    func launchMoshi(_ arguments: [String] = ["--reset-preview"], environment: [String: String] = [:],
                     reduceAnimations: Bool = false) -> XCUIApplication {
        continueAfterFailure = false
        // Each scenario starts from a stable phone orientation. A prior
        // landscape test can deliver its orientation callback after teardown.
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"] + arguments
        if #available(iOS 26, *), reduceAnimations { app.launchArguments.append("--reduce-ui-test-animations") }
        app.launchEnvironment.merge(environment) { _, new in new }
        if app.state != .notRunning {
            app.terminate()
            _ = app.wait(for: .notRunning, timeout: 5)
        }
        app.launch()

        // The app's catalog can restore a legacy keychain pairing independently
        // of --reset-preview. Remove only that stale test pairing, then relaunch
        // so local-preview scenarios never inherit a prior remote snapshot.
        if arguments.contains("--reset-preview") && !arguments.contains("--restore-ui-test-connection") {
            app.tabBars.buttons["System"].tap()
            let connection = app.buttons["system.connection"]
            if connection.appears(within: 3) && !connection.label.contains("未配对") {
                connection.tap()
                let unpair = app.buttons["解除这台手机与 Mac 的连接"]
                if unpair.appears(within: 3) {
                    unpair.tap()
                    app.buttons["解除连接"].tap()
                    _ = unpair.waitForNonExistence(timeout: 10)
                }
                app.navigationBars.buttons["完成"].tap()
                app.terminate()
                _ = app.wait(for: .notRunning, timeout: 5)
                app.launch()
            }
            // Cleanup inspection temporarily selects System. Restore the
            // deterministic task home used by local-preview callers.
            app.tabBars.buttons["Task"].tap()
        }
        return app
    }

    func fixture(_ name: String) throws -> [String: String] {
        guard let url = Bundle(for: type(of: self)).url(forResource: name, withExtension: "json") else {
            throw XCTSkip("Requires the isolated Mac bridge's \(name).json")
        }
        return try JSONDecoder().decode([String: String].self, from: Data(contentsOf: url))
    }

    func pairMac(_ value: [String: String], environment: [String: String] = [:],
                 reduceAnimations: Bool = false, expectConnection: Bool = true) throws -> XCUIApplication {
        let invitation = try XCTUnwrap(value["invitation"])
        let app = launchMoshi(environment: environment, reduceAnimations: reduceAnimations)
        app.tabBars.buttons["System"].tap()
        app.buttons["system.connection"].tap()
        let input = app.element("macPairingInput")
        XCTAssertTrue(input.appears(within: 15))
        input.tap()
        input.typeText(invitation)
        app.buttons["pairMac"].tap()
        if expectConnection {
            // The tab bar exists even before pairing. Wait for sync and the connection page to close.
            let connected = app.buttons.matching(identifier: "system.connection")
                .matching(NSPredicate(format: "label CONTAINS %@", "已连接")).firstMatch
            XCTAssertTrue(connected.appears(within: 20))
        }
        return app
    }

    func waitFor(_ element: XCUIElement, label: String) -> Bool {
        let check = NSPredicate(format: "exists == true AND label CONTAINS %@", label)
        return XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: check, object: element)], timeout: 10) == .completed
    }

    func waitForCount(_ query: XCUIElementQuery, _ count: Int) -> Bool {
        let check = NSPredicate(format: "count == %d", count)
        return XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: check, object: query)], timeout: 20) == .completed
    }

    func waitUntil(timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line,
                   _ condition: @escaping @MainActor () -> Bool) {
        if condition() { return }
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            MainActor.assumeIsolated { condition() }
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: timeout), .completed, file: file, line: line)
    }

    func reveal(_ target: XCUIElement, _ app: XCUIApplication, bottomInset: CGFloat = 0,
                file: StaticString = #filePath, line: UInt = #line) {
        for _ in 0..<6 {
            if target.isHittable && target.frame.maxY < app.frame.maxY - bottomInset { return }
            if target.exists && target.frame.maxY < app.frame.midY { app.swipeDown() } else { app.swipeUp() }
        }
        XCTAssertTrue(target.isHittable, file: file, line: line)
    }

    func replace(_ field: XCUIElement, with value: String) {
        XCTAssertTrue(field.appears(within: 5))
        field.tap()
        let current = field.value as? String ?? ""
        let previous = current == field.placeholderValue ? "" : current
        if !previous.isEmpty { field.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.5)).tap() }
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: previous.count) + value)
        XCTAssertEqual(field.value as? String, value)
    }

    func confirmSheet(_ title: String, _ app: XCUIApplication) {
        let button = app.sheets.buttons[title]
        var previous = CGRect.zero
        waitUntil(timeout: 5) {
            guard button.exists, button.isHittable else { return false }
            let frame = button.frame
            defer { previous = frame }
            return frame == previous && !frame.isEmpty
        }
        button.tap()
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 5))
    }

    func screenshot(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}

@MainActor extension XCUIApplication {
    func element(_ id: String) -> XCUIElement {
        descendants(matching: .any).matching(identifier: id).firstMatch
    }

    func openBot(_ conversationID: String) {
        tabBars.buttons["Bot"].tap()
        let row = buttons["remoteBot.\(conversationID)"]
        XCTAssertTrue(row.appears(within: 15))
        row.tap()
    }

    // The comparison and mobile-server fixtures both expose session "s" named "test".
    // Idle sessions need not be in Recents. Search by name, then select by stable ID.
    @discardableResult func openFixtureSession() -> XCUIElement {
        tabBars.buttons["Task"].tap()
        let search = searchFields.firstMatch
        search.tap()
        search.typeText("test")
        let session = buttons["home.session.s"]
        XCTAssertTrue(session.appears(within: 10))
        session.tap()
        return session
    }

    func openTaskBoard(_ hostID: String) {
        tabBars.buttons["Task"].tap()
        buttons["home.server.\(hostID)"].tap()
        buttons["server.more"].tap()
        buttons["全部项目"].tap()
        buttons["workspaces.directoryActions"].tap()
        buttons["任务看板与聚焦"].tap()
        XCTAssertTrue(buttons["chooseStage"].appears(within: 5))
    }

    func selectSessionMode(_ mode: String, style: String? = nil) {
        buttons["terminal.menu"].tap()
        buttons["会话与终端设置"].tap()
        if let style { buttons[style].tap() }
        buttons[mode].tap()
        navigationBars.buttons["完成"].tap()
    }

    func openPreviewTerminal() {
        let row = buttons["home.session.build-package"]
        XCTAssertTrue(row.appears(within: 5))
        row.tap()
        XCTAssertTrue(textFields["terminalInput"].appears(within: 5))
    }
}

@MainActor final class MoshiUITests: XCTestCase {
    private func openTerminalSettings(_ app: XCUIApplication) {
        app.openPreviewTerminal()
        app.buttons["终端设置"].tap()
        XCTAssertTrue(app.textFields["terminalSize"].appears(within: 5))
    }

    func testSettingsThemesAndTypedSizePersist() {
        let app = launchMoshi(reduceAnimations: true)
        openTerminalSettings(app)
        for theme in ["light", "system", "dark"] {
            let button = app.buttons["theme.\(theme)"]
            button.tap()
            XCTAssertTrue(button.isSelected)
        }
        let size = app.textFields["terminalSize"]
        size.tap()
        let previous = (size.value as? String) ?? ""
        size.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: previous.count) + "18")
        app.buttons["settingsDone"].tap()
        XCTAssertTrue(size.waitForNonExistence(timeout: 5))
        app.terminate()
        let restored = launchMoshi([], reduceAnimations: true)
        openTerminalSettings(restored)
        XCTAssertTrue(restored.buttons["theme.dark"].isSelected)
        XCTAssertEqual(restored.textFields["terminalSize"].value as? String, "18")
    }

    func testVoiceSettingsAreThreeLevelsDeep() {
        let app = launchMoshi(reduceAnimations: true)
        app.tabBars.buttons["System"].tap()
        XCTAssertFalse(app.buttons["theme.dark"].exists)
        app.buttons["my.voice"].tap()
        XCTAssertTrue(app.element("voice.status").appears(within: 5))
        XCTAssertTrue(app.buttons["voice.mode.auto"].isSelected)
        screenshot("voice-settings")
        app.buttons["voice.online"].tap()
        XCTAssertTrue(app.secureTextFields["voice.key"].appears(within: 5))
        screenshot("voice-online")
        app.navigationBars.buttons.firstMatch.tap()
        app.buttons["voice.offline"].tap()
        XCTAssertTrue(app.staticTexts["苹果设备端识别"].appears(within: 5))
        screenshot("voice-offline")
        app.navigationBars.buttons.firstMatch.tap()
        app.buttons["voice.hotwords"].tap()
        let word = app.textFields["voice.newWord"]
        XCTAssertTrue(word.appears(within: 5))
        word.tap()
        word.typeText("df_core\n")
        XCTAssertTrue(app.staticTexts["df_core"].appears(within: 5))
        screenshot("voice-hotwords")
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.buttons["voice.hotwords"].label.contains("我的词 1 个"))
    }

    func testTaskOpensTerminalAndChatHasBotCreation() {
        let app = launchMoshi(reduceAnimations: true)
        app.openPreviewTerminal()
        XCTAssertTrue(app.navigationBars["package-check"].exists)
        XCTAssertTrue(app.staticTexts["预览终端 · 输入不会执行到远端"].exists)
        app.navigationBars.buttons.firstMatch.tap()
        app.tabBars.buttons["Bot"].tap()
        app.buttons["bot.add"].tap()
        XCTAssertTrue(app.buttons["newConversation"].exists)
        app.buttons["newBot"].tap()
        XCTAssertTrue(app.textFields["botName"].appears(within: 5))
        XCTAssertTrue(app.buttons["botRunHost"].exists)
    }

    func testAttentionInboxListsWaitingTasksAcrossStages() {
        let app = launchMoshi(reduceAnimations: true)
        let approval = app.buttons["home.approval.allow"]
        XCTAssertTrue(approval.appears(within: 5))
        XCTAssertTrue(app.buttons["home.approval.deny"].exists)
        XCTAssertTrue(app.buttons["home.server.aurora"].label.contains("2 个待确认"))
        screenshot("home-attention")
        // The board groups sessions by status. Both pending sessions must survive the switch.
        app.buttons["home.boardToggle"].tap()
        let first = app.buttons.matching(NSPredicate(format: "label CONTAINS 'aurora-pr'")).firstMatch
        XCTAssertTrue(first.appears(within: 5))
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS 'vector-test'")).firstMatch.exists)
        screenshot("home-session-board")
        first.tap()
        XCTAssertTrue(app.navigationBars["aurora-pr"].appears(within: 5))
    }

    func testFocusFromRowMenuAndBack() {
        let app = launchMoshi(reduceAnimations: true)
        app.openTaskBoard("mac")
        app.buttons["stageChip.design"].tap()
        let task = app.buttons["board.task.d1"]
        XCTAssertTrue(task.appears(within: 5))
        task.press(forDuration: 0.75)
        app.buttons["聚焦"].tap()
        app.buttons["★ 仅看聚焦"].tap()
        XCTAssertTrue(task.exists)
        app.buttons["stageChip.develop"].tap()
        XCTAssertTrue(app.buttons["board.task.dev2"].appears(within: 5))
        XCTAssertFalse(task.exists)
    }

    func testTaskListScrollsClearOfTheTabBar() {
        let app = launchMoshi(reduceAnimations: true)
        let last = app.buttons["home.server.win"]
        let tab = app.tabBars.buttons["Task"]
        XCTAssertTrue(tab.appears(within: 5))
        app.swipeUp()
        reveal(last, app)
        screenshot("home-scrolled-to-end")
        XCTAssertLessThanOrEqual(last.frame.maxY, tab.frame.minY, "Last server is covered by the tab bar")
    }

    func testBottomNavigationBotMenuAndMyLayout() {
        let app = launchMoshi(reduceAnimations: true)
        XCTAssertTrue(app.tabBars.buttons["Task"].appears(within: 5))
        XCTAssertTrue(app.tabBars.buttons["Chat"].exists)
        app.tabBars.buttons["Bot"].tap()
        XCTAssertTrue(app.searchFields.firstMatch.appears(within: 5))
        XCTAssertFalse(app.buttons["system.connection"].exists)
        app.buttons["bot.code"].tap()
        app.buttons["bot.more"].tap()
        app.buttons["置顶对话"].tap()
        app.buttons["bot.more"].tap()
        app.buttons["取消置顶"].tap()
        app.navigationBars.buttons.firstMatch.tap()
        app.tabBars.buttons["System"].tap()
        XCTAssertTrue(app.buttons["system.connection"].appears(within: 5))
        XCTAssertTrue(app.buttons["system.hosts"].exists)
        XCTAssertFalse(app.staticTexts["Raindrop"].exists)
    }

    func testPhoneLayoutAndTerminalKeyboardInBothOrientations() {
        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = launchMoshi(reduceAnimations: true)
        screenshot("home-portrait")
        openTerminalSettings(app)
        screenshot("settings-portrait")
        app.buttons["settingsDone"].tap()
        let input = app.textFields["terminalInput"]
        input.tap()
        input.typeText("pwd")
        assertInputIsVisible(input, app: app)
        screenshot("terminal-keyboard-portrait")
        XCUIDevice.shared.orientation = .landscapeLeft
        waitUntil(timeout: 5) { app.frame.width > app.frame.height && app.keyboards.firstMatch.exists }
        assertInputIsVisible(input, app: app)
        screenshot("terminal-keyboard-landscape")
        app.buttons["预览输入"].tap()
        XCTAssertTrue(app.staticTexts["❯ pwd"].appears(within: 5))
    }

    private func assertInputIsVisible(_ input: XCUIElement, app: XCUIApplication) {
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.appears(within: 5))
        waitUntil(timeout: 5) { input.isHittable }
        XCTAssertTrue(input.isHittable)
        XCTAssertGreaterThan(input.frame.width, 100)
        XCTAssertGreaterThanOrEqual(input.frame.minX, app.frame.minX)
        XCTAssertLessThanOrEqual(input.frame.maxX, app.frame.maxX)
        XCTAssertLessThanOrEqual(input.frame.maxY, keyboard.frame.minY + 1, "输入框不能被键盘覆盖")
        XCTAssertTrue(app.staticTexts["terminalHeading"].isHittable)
    }
}

extension MoshiUITests {
    func testWorkBoardLeadingSwipeRevealsArchiveAndRemovesSession() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing", "--reset-preview", "--isolated-drafts", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        app.launch()

        let homeMenu = app.buttons["workHome.menu"]
        XCTAssertTrue(homeMenu.waitForExistence(timeout: 10))
        homeMenu.tap()
        let board = app.buttons["drawer.work.board"]
        waitUntil(timeout: 5) { board.exists && board.isHittable }
        board.tap()

        let addMenu = app.buttons["workBoard.addMenu"]
        waitUntil(timeout: 5) { addMenu.exists && addMenu.isEnabled && addMenu.isHittable }
        let addExisting = app.buttons["添加已有会话"]
        if !addExisting.exists { addMenu.tap() }
        XCTAssertTrue(addExisting.waitForExistence(timeout: 5))
        addExisting.tap()

        let pickerPrefix = "workBoard.picker."
        let choice = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", pickerPrefix)).firstMatch
        waitUntil(timeout: 5) { choice.exists && choice.isHittable }
        // Capture the ID before the picker removes the chosen session from its list.
        let itemID = choice.identifier.dropFirst(pickerPrefix.count)
        choice.tap()
        let done = app.navigationBars.buttons["完成"]
        XCTAssertTrue(done.waitForExistence(timeout: 5))
        done.tap()
        XCTAssertTrue(done.waitForNonExistence(timeout: 5))

        let row = app.buttons["workBoard.row.\(itemID)"]
        waitUntil(timeout: 5) { row.exists && row.isHittable }
        let archive = app.buttons["归档"]
        XCTAssertFalse(archive.exists && archive.isHittable)
        let start = row.coordinate(withNormalizedOffset: CGVector(dx: 0.22, dy: 0.5))
        let end = row.coordinate(withNormalizedOffset: CGVector(dx: 0.75, dy: 0.5))
        start.press(forDuration: 0.06, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.12)
        XCTAssertTrue(archive.waitForExistence(timeout: 5))
        XCTAssertTrue(archive.isHittable)
        archive.tap()
        XCTAssertTrue(row.waitForNonExistence(timeout: 5))

        let boardMenu = app.buttons["workBoard.menu"]
        waitUntil(timeout: 5) { boardMenu.exists && boardMenu.isHittable }
        boardMenu.tap()
        let drawerHome = app.buttons["drawer.work.home"]
        waitUntil(timeout: 5) { drawerHome.exists && drawerHome.isHittable }
    }

    func testWorkDrawerInteractivePanAndWorldSwitch() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        // Launch isolated preview directly. The compact shell has no legacy tab bar.
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing", "--reset-preview", "--isolated-drafts", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        app.launch()
        let workMenu = app.buttons["workHome.menu"]
        let chatMenu = app.buttons["chatHome.menu"]
        let work = app.buttons["drawer.world.work"]
        let chat = app.buttons["drawer.world.chat"]
        XCTAssertTrue(workMenu.waitForExistence(timeout: 10))

        func point(_ x: CGFloat) -> XCUICoordinate {
            // Use the clear area below the preview rows for the non-edge control drag.
            app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: 0.74))
        }
        func drag(from: CGFloat, to: CGFloat) {
            point(from).press(forDuration: 0.06, thenDragTo: point(to), withVelocity: .slow, thenHoldForDuration: 0.12)
        }
        func tapCenter(_ button: XCUIElement) {
            let frame = button.frame
            XCTAssertTrue(app.frame.contains(frame))
            app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: frame.midX, dy: frame.midY)).tap()
        }
        // The panel remains mounted to preserve its scroll position. Verify
        // hit testing on both sides of each transition, not tree membership.
        XCTAssertFalse(chat.exists && chat.isHittable)
        drag(from: 0.28, to: 0.84)
        XCTAssertTrue(workMenu.exists)
        XCTAssertFalse(chat.exists && chat.isHittable)
        drag(from: 0.035, to: 0.76)
        waitUntil(timeout: 5) { chat.exists && chat.isHittable }
        XCTAssertTrue(app.buttons["drawer.work.home"].isHittable)
        chat.tap()
        XCTAssertTrue(app.buttons["drawer.chat.newChat"].waitForExistence(timeout: 5))
        drag(from: 0.68, to: 0.04)
        waitUntil(timeout: 5) { chatMenu.exists && (!chat.exists || !chat.isHittable) }
        tapCenter(chatMenu)
        waitUntil(timeout: 5) { work.exists && work.isHittable }
        work.tap()
        XCTAssertTrue(app.buttons["drawer.work.home"].waitForExistence(timeout: 5))
        point(0.975).tap()
        waitUntil(timeout: 5) { workMenu.exists && (!work.exists || !work.isHittable) }
        let session = app.buttons["workHome.row.session:build-package"]
        XCTAssertTrue(session.waitForExistence(timeout: 5))
        tapCenter(session)
        XCTAssertTrue(app.staticTexts["terminalHeading"].waitForExistence(timeout: 5))
    }
}

extension MoshiUITests {
    func testVoiceShortcutOpensRecorderAndPromptStaysInDraft() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing", "--reset-preview", "--isolated-drafts", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        #if DEBUG
        let scheme = "moshi-dev"
        #else
        let scheme = "moshi"
        #endif
        app.open(try XCTUnwrap(URL(string: "\(scheme)://voice")))
        let hold = app.descendants(matching: .any)["voice.hold"]
        XCTAssertTrue(hold.waitForExistence(timeout: 10))
        app.buttons["关闭语音输入"].tap()
        XCTAssertTrue(hold.waitForNonExistence(timeout: 5))
        app.open(try XCTUnwrap(URL(string: "\(scheme)://chat?prompt=Review%20this")))
        let field = app.descendants(matching: .any)["composer.input"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        let filled = expectation(for: NSPredicate(format: "value == %@", "Review this"), evaluatedWith: field)
        wait(for: [filled], timeout: 5)
        XCTAssertFalse(hold.exists)
    }
}
