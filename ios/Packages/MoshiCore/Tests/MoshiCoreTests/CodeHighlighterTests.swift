import MoshiCore
import Testing

struct CodeHighlighterTests {
    @Test(arguments: [
        ("Swift", CodeLanguage.swift), ("ts", .typescript), ("src/Screen.TSX", .typescript),
        ("js", .javascript), ("App.jsx", .javascript), ("rs", .rust), ("go", .go), ("py", .python),
        ("jsonl", .json), (" yml ", .yaml), ("scripts/build.sh", .bash), ("zsh", .bash), ("patch", .diff),
        ("sql", .sql), ("html", .html), ("css", .css), ("md", .markdown), ("notes.txt", .plain),
    ])
    func resolvesLanguageHints(hint: String, language: CodeLanguage) {
        #expect(CodeLanguage(hint: hint) == language)
    }

    @Test func swiftTokensPreserveEveryCharacterAndLine() {
        let first = #"let value: String = build(item.name, "a \"b\"") // 试一下"#
        let second = "return 1.25e-3"
        let rows = CodeHighlighter.tokenize(first + "\r\n" + second + "\n", language: "swift")
        #expect(rows.map { $0.map(\.text).joined() } == [first, second, ""])
        #expect(rows.flatMap { $0 }.filter { $0.kind != .plain } == [
            .init(kind: .keyword, text: "let"), .init(kind: .type, text: "String"), .init(kind: .function, text: "build"),
            .init(kind: .property, text: "name"), .init(kind: .string, text: #""a \"b\"""#), .init(kind: .comment, text: "// 试一下"),
            .init(kind: .keyword, text: "return"), .init(kind: .number, text: "1.25e-3"),
        ])
    }

    @Test func carriesBlockCommentsAndMultilineStringsAcrossRows() {
        let swift = "/* outer /* inner\nend */ still inside */ let x = 1"
        let rows = CodeHighlighter.tokenize(swift, language: "swift")
        #expect(rows[0] == [.init(kind: .comment, text: "/* outer /* inner")])
        #expect(rows[1].filter { $0.kind != .plain }.map(\.text) == ["end */ still inside */", "let", "1"])
        let python = "def render():\n  '''start\nend''' # comment"
        let highlighted = CodeHighlighter.tokenize(python, language: "py")
        #expect(highlighted[1].last == .init(kind: .string, text: "'''start"))
        #expect(highlighted[2].map(\.kind) == [.string, .plain, .comment])
        #expect(visible("format x1 for", "py") == [.init(kind: .keyword, text: "for")])
    }

    @Test func formatsDataAndMarkupLanguages() {
        #expect(visible(#"{"key":true,"data":"value"}"#, "json").map(\.kind) == [.property, .keyword, .property, .string])
        #expect(visible("-0.5e+2", "json") == [.init(kind: .number, text: "-0.5e+2")])
        #expect(visible("is-ready: false # note", "yml").map(\.kind) == [.property, .keyword, .comment])
        #expect(visible("SELECT COUNT(id) FROM t -- all", "sql").map(\.kind) == [.keyword, .function, .keyword, .comment])
        #expect(visible("<my-tag data-label=\"demo\">Text</my-tag>", "html").map(\.kind) == [.type, .property, .string, .type])
        #expect(visible("color: rgb(0, 1, 2);", "css").map(\.kind) == [.property, .function, .number, .number, .number])
        #expect(visible("--tone: blue;", "css") == [.init(kind: .property, text: "--tone")])
        #expect(visible("# Heading\nUse `code`.", "md").map(\.kind) == [.keyword, .string])
        #expect(visible("let end = 0xff", "rs").map(\.text) == ["let", "0xff"])
        #expect(visible("echo word#suffix # comment", "sh").map(\.text) == ["echo", "# comment"])
    }

    @Test func distinguishesDiffHeadersFromHunkContent() {
        let diff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- old\n+++ new\n same\n"
        #expect(CodeHighlighter.tokenize(diff, language: "patch").map { $0.first?.kind } == [
            .diffHeader, .diffHeader, .diffHeader, .diffHeader, .diffRemoved, .diffAdded, .plain, nil,
        ])
    }

    @Test func boundsPreviewWithoutSplittingUTF8() {
        #expect(CodeHighlighter.tokenize("", language: "swift") == [[]])
        let repeated = String(repeating: "x\n", count: 10_000)
        #expect(CodeHighlighter.tokenize(repeated, language: "swift").count == CodeHighlighter.maxLines)
        let prefix = String(repeating: "x", count: CodeHighlighter.maxBytes - 1)
        let long = prefix + "🙂" + String(repeating: "y", count: 100_000)
        #expect(CodeHighlighter.tokenize(long, language: "unknown") == [[.init(kind: .plain, text: prefix)]])
    }

    @Test func tokenizeAllPreservesLinesBeyondHighlightBudget() {
        let lines = (1...500).map { "let line\($0) = \($0)" }
        let rows = CodeHighlighter.tokenizeAll(lines.joined(separator: "\n"), language: "swift")
        #expect(rows.count == 500)
        #expect(rows[0].contains { $0.kind == .keyword && $0.text == "let" })
        #expect(rows[499] == [.init(kind: .plain, text: "let line500 = 500")])
    }

    private func visible(_ source: String, _ language: String) -> [CodeToken] {
        CodeHighlighter.tokenize(source, language: language).flatMap { $0 }.filter { $0.kind != .plain }
    }
}
