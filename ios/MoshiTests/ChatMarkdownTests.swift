import XCTest
@testable import Moshi

final class ChatMarkdownTests: XCTestCase {
    func testTechnicalAnswerBlocks() {
        let source = """
        # 方案

        先看 **原因**，再运行 `SELECT 1`。

        - 数据文件
        - WAL

        > 恢复依赖日志。

        | 类型 | 作用 |
        | --- | --- |
        | WAL | 恢复 |

        ```sql
        SELECT * FROM logs;
        ```
        """
        XCTAssertEqual(ChatMarkdownDocument(source).blocks, [
            .heading(1, "方案"),
            .paragraph("先看 **原因**，再运行 `SELECT 1`。"),
            .list([.init(marker: "•", text: "数据文件", depth: 0), .init(marker: "•", text: "WAL", depth: 0)]),
            .quote("恢复依赖日志。"),
            .table(["类型", "作用"], [["WAL", "恢复"]]),
            .code("sql", "SELECT * FROM logs;"),
        ])
    }

    func testUnfinishedFenceAndEscapedTableCell() {
        XCTAssertEqual(ChatMarkdownDocument("```mermaid\nA --> B").blocks, [.code("mermaid", "A --> B")])
        XCTAssertEqual(ChatMarkdownDocument("A | B\n--- | ---\n`a\\|b` | value").blocks,
                       [.table(["A", "B"], [["`a|b`", "value"]])])
    }

    func testOrderedListRuleAndPlainText() {
        XCTAssertEqual(ChatMarkdownDocument("1. first\n2. second\n\n---\n\nordinary *text*").blocks, [
            .list([.init(marker: "1.", text: "first", depth: 0), .init(marker: "2.", text: "second", depth: 0)]),
            .rule,
            .paragraph("ordinary *text*"),
        ])
    }
}
