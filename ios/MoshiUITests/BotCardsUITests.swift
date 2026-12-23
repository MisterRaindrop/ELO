import XCTest

@MainActor final class BotCardsUITests: XCTestCase {
    func testEveryBotCardSendsItsAction() {
        let app = launchMoshi(["--bot-cards-ui-test"])
        let last = app.staticTexts["botCards.last"]
        func tap(_ id: String, _ expected: String, index: Int = 0, file: StaticString = #filePath, line: UInt = #line) {
            let button = app.buttons.matching(identifier: id).element(boundBy: index)
            if !button.isHittable { app.swipeUp() }
            XCTAssertTrue(button.appears(within: 5), id, file: file, line: line); button.tap()
            XCTAssertEqual(last.label, expected, file: file, line: line)
        }
        XCTAssertTrue(app.staticTexts["任务 · 登录超时"].appears(within: 10))
        tap("botCard.确认执行", "confirm e1")
        tap("botCard.回复", "reply e1")
        tap("botCard.取消任务", "cancel e1")
        tap("botCard.允许", "decide a1 e2 true false")
        tap("botCard.总是允许", "decide a1 e2 true true")
        tap("botCard.拒绝", "decide a1 e2 false false")
        tap("botCard.确认完成", "done e3")
        screenshot("bot-cards-top")
        app.swipeUp()
        app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "直接替换")).firstMatch.tap()
        XCTAssertEqual(last.label, "choose e4 c1 2")
        app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "pr-1842")).firstMatch.tap()
        tap("botCard.提交", "answer e5 pr-1842")
        tap("botCard.开始", "offer m7 true")
        tap("botCard.撤销", "undo m8")
        let pause = app.buttons["暂停"]
        if !pause.isHittable { app.swipeUp() }
        pause.tap(); XCTAssertEqual(last.label, "pause e6")
        screenshot("bot-cards-bottom")
    }
}
