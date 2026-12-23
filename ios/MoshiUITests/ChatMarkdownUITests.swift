import XCTest

@MainActor final class ChatMarkdownUITests: XCTestCase {
    func testMarkdownBlocksRenderAsNativeContent() {
        let app = launchMoshi(["--markdown-ui-test"])

        let prose = app.staticTexts.matching(NSPredicate(format: "label CONTAINS '技术方案'")).firstMatch
        XCTAssertTrue(prose.appears(within: 5))
        XCTAssertFalse(prose.label.contains("# 技术方案"))
        XCTAssertTrue(prose.label.contains("记录日志"))
        XCTAssertTrue(prose.label.contains("先验证外部结果。"))
        XCTAssertTrue(app.staticTexts["列名"].exists)
        XCTAssertTrue(app.staticTexts["LSN"].exists)
        XCTAssertTrue(app.staticTexts["SELECT 1;"].exists)
        XCTAssertTrue(app.buttons["复制代码"].exists)
        XCTAssertTrue(app.staticTexts["Mermaid 图表"].exists)

        screenshot("chat-markdown-rendering")
    }
}
