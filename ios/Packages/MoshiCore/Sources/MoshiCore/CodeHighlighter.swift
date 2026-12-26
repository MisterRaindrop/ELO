import Foundation

public enum CodeTokenKind: String, Equatable, Sendable {
    case plain, keyword, string, comment, number, type, function, property, diffAdded, diffRemoved, diffHeader
}

public struct CodeToken: Equatable, Sendable {
    public let kind: CodeTokenKind
    public let text: String

    public init(kind: CodeTokenKind, text: String) {
        self.kind = kind
        self.text = text
    }
}

public enum CodeLanguage: String, Equatable, Sendable {
    case swift, typescript, javascript, rust, go, python, json, yaml, bash, diff, sql, html, css, markdown, plain

    public init(hint: String) {
        let name = hint.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filename = name.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last ?? ""
        let key = filename.split(separator: ".").last.map(String.init) ?? ""
        self = switch key {
        case "ts", "tsx", "mts", "cts": .typescript
        case "js", "jsx", "mjs", "cjs": .javascript
        case "rs": .rust
        case "py", "pyi": .python
        case "jsonc", "jsonl", "ndjson": .json
        case "yml": .yaml
        case "sh", "zsh", "shell", "console", "fish", "ksh": .bash
        case "patch", "udiff": .diff
        case "psql", "mysql", "sqlite": .sql
        case "htm", "xhtml", "xml", "svg": .html
        case "scss", "sass", "less": .css
        case "md", "mdx": .markdown
        default: Self(rawValue: key) ?? .plain
        }
    }
}

public enum CodeHighlighter {
    public static let maxLines = 400
    public static let maxBytes = 40_000

    /// Tokenizes a preview of up to `maxLines` and `maxBytes` (UTF-8).
    /// Rows exclude newline separators and preserve their source text. Empty rows have no tokens.
    public static func tokenize(_ source: String, language: String) -> [[CodeToken]] {
        let bytes = Array(source.utf8.prefix(maxBytes + 1))
        var end = min(bytes.count, maxBytes)
        if end < bytes.count {
            while bytes[end] & 0xc0 == 0x80 { end -= 1 }
        }
        let preview = String(decoding: bytes.prefix(end), as: UTF8.self)
        let lines = preview.split(maxSplits: maxLines, omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        let language = CodeLanguage(hint: language)
        if language == .plain { return lines.prefix(maxLines).map { wholeLine($0, kind: .plain) } }
        if language == .diff {
            var diff = DiffTokenizer()
            return lines.prefix(maxLines).map { wholeLine($0, kind: diff.kind($0)) }
        }
        var lexer = LineTokenizer(language: language)
        return lines.prefix(maxLines).map { lexer.tokenize($0) }
    }

    /// Tokenizes the entire source without dropping lines past `maxLines`/`maxBytes`:
    /// lines within the highlight budget are syntax-highlighted and remaining lines
    /// are preserved verbatim as `.plain` tokens.
    public static func tokenizeAll(_ source: String, language: String) -> [[CodeToken]] {
        let allLines = source.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        let language = CodeLanguage(hint: language)
        if language == .plain { return allLines.map { wholeLine($0, kind: .plain) } }
        var rows: [[CodeToken]] = []
        rows.reserveCapacity(allLines.count)
        var byteBudget = maxBytes
        if language == .diff {
            var diff = DiffTokenizer()
            for (index, line) in allLines.enumerated() {
                if index < maxLines && byteBudget >= line.utf8.count {
                    byteBudget -= line.utf8.count
                    rows.append(wholeLine(line, kind: diff.kind(line)))
                } else {
                    rows.append(wholeLine(line, kind: .plain))
                }
            }
            return rows
        }
        var lexer = LineTokenizer(language: language)
        for (index, line) in allLines.enumerated() {
            if index < maxLines && byteBudget >= line.utf8.count {
                byteBudget -= line.utf8.count
                rows.append(lexer.tokenize(line))
            } else {
                rows.append(wholeLine(line, kind: .plain))
            }
        }
        return rows
    }

    private static func wholeLine(_ line: Substring, kind: CodeTokenKind) -> [CodeToken] {
        line.isEmpty ? [] : [CodeToken(kind: kind, text: String(line))]
    }

    private struct DiffTokenizer {
        var oldRemaining = 0
        var newRemaining = 0

        mutating func kind(_ line: Substring) -> CodeTokenKind {
            if line.hasPrefix("@@") {
                let header = /^@@ -[0-9]+(?:,([0-9]+))? \+[0-9]+(?:,([0-9]+))? @@/
                let match = line.prefixMatch(of: header)
                oldRemaining = match.map { $0.1.flatMap { Int($0) } ?? 1 } ?? 0
                newRemaining = match.map { $0.2.flatMap { Int($0) } ?? 1 } ?? 0
                return .diffHeader
            }
            if oldRemaining > 0 || newRemaining > 0 {
                switch line.first {
                case "-" where oldRemaining > 0: oldRemaining -= 1; return .diffRemoved
                case "+" where newRemaining > 0: newRemaining -= 1; return .diffAdded
                case " " where oldRemaining > 0 && newRemaining > 0:
                    oldRemaining -= 1
                    newRemaining -= 1
                default: break
                }
            }
            let headers = ["diff ", "index ", "--- ", "+++ ", "*** ", "new file mode ", "deleted file mode ",
                           "old mode ", "new mode ", "similarity index ", "rename from ", "rename to ", "\\ No newline"]
            if headers.contains(where: { line.hasPrefix($0) }) {
                oldRemaining = 0
                newRemaining = 0
                return .diffHeader
            }
            if line.hasPrefix("+") { return .diffAdded }
            if line.hasPrefix("-") { return .diffRemoved }
            return .plain
        }
    }

    private struct Span {
        let start: String
        let end: String
        var kind: CodeTokenKind = .string
        var multiline = false
        var escapes = false
        var doubledEnd = false
        var nested = false
    }

    private struct OpenSpan {
        let span: Span
        var depth = 1

        mutating func consume(in line: Substring, from start: String.Index) -> String.Index {
            var index = start
            while index < line.endIndex {
                if span.escapes && line[index] == "\\" {
                    line.formIndex(after: &index)
                    if index < line.endIndex { line.formIndex(after: &index) }
                } else if line[index...].hasPrefix(span.end) {
                    line.formIndex(&index, offsetBy: span.end.count)
                    if span.doubledEnd && line[index...].hasPrefix(span.end) {
                        line.formIndex(&index, offsetBy: span.end.count)
                    } else {
                        depth -= 1
                        if depth == 0 { break }
                    }
                } else if span.nested && line[index...].hasPrefix(span.start) {
                    depth += 1
                    line.formIndex(&index, offsetBy: span.start.count)
                } else {
                    line.formIndex(after: &index)
                }
            }
            return index
        }
    }

    private struct LineTokenizer {
        let language: CodeLanguage
        let rules: Rules
        var open: OpenSpan?
        var inTag = false
        var expectingTagName = false

        init(language: CodeLanguage) {
            self.language = language
            rules = Rules(language: language)
        }

        mutating func tokenize(_ line: Substring) -> [CodeToken] {
            if open == nil, language == .markdown, isHeading(line) { return CodeHighlighter.wholeLine(line, kind: .keyword) }
            var tokens: [CodeToken] = []
            var index = line.startIndex
            var plainStart = index
            var previous: Character?

            func emit(_ kind: CodeTokenKind, from start: String.Index, to end: String.Index) {
                if plainStart < start { tokens.append(CodeToken(kind: .plain, text: String(line[plainStart..<start]))) }
                if start < end { tokens.append(CodeToken(kind: kind, text: String(line[start..<end]))) }
                plainStart = end
            }

            while index < line.endIndex {
                let start = index
                let character = line[index]
                if var span = open {
                    index = span.consume(in: line, from: index)
                    emit(span.span.kind, from: start, to: index)
                    open = span.depth == 0 ? nil : span
                    previous = nil
                    continue
                }
                if let comment = rules.lineComment, line[index...].hasPrefix(comment),
                   comment != "#" || index == line.startIndex || line[line.index(before: index)].isWhitespace {
                    emit(.comment, from: start, to: line.endIndex)
                    index = line.endIndex
                    continue
                }
                if let opening = rules.spans.first(where: { line[index...].hasPrefix($0.start) }),
                   opening.kind == .comment || language != .html || inTag {
                    var span = OpenSpan(span: opening)
                    index = span.consume(in: line, from: line.index(start, offsetBy: opening.start.count))
                    let property = opening.kind == .string && (language == .json || language == .yaml)
                        && nextNonWhitespace(in: line, after: index) == ":"
                    emit(property ? .property : opening.kind, from: start, to: index)
                    if span.depth > 0, opening.multiline { open = span }
                    previous = nil
                    continue
                }
                if language == .html {
                    if character == "<" { inTag = true; expectingTagName = true }
                    if character == ">" { inTag = false; expectingTagName = false }
                }
                if language != .markdown, language != .html, let digit = numberStart(in: line, at: start) {
                    index = numberEnd(in: line, from: digit)
                    emit(.number, from: start, to: index)
                } else if character.isLetter || character == "_" || character == "$" || (language == .css && character == "-") {
                    repeat { line.formIndex(after: &index) } while index < line.endIndex && isWord(line[index])
                    let word = String(line[start..<index])
                    let next = nextNonWhitespace(in: line, after: index)
                    if let kind = wordKind(word, previous: previous, next: next) { emit(kind, from: start, to: index) }
                } else {
                    line.formIndex(after: &index)
                }
                if !character.isWhitespace { previous = line[line.index(before: index)] }
            }
            if plainStart < line.endIndex { tokens.append(CodeToken(kind: .plain, text: String(line[plainStart...]))) }
            return tokens
        }

        private mutating func wordKind(_ word: String, previous: Character?, next: Character?) -> CodeTokenKind? {
            if language == .html {
                guard inTag else { return nil }
                if expectingTagName { expectingTagName = false; return .type }
                return previous == "=" ? .string : .property
            }
            if language == .yaml && next == ":" { return .property }
            let key = language == .sql ? word.lowercased() : word
            if rules.keywords.contains(key) { return .keyword }
            if rules.types.contains(key) { return .type }
            guard rules.memberSyntax || language == .sql || language == .css else { return nil }
            if next == "(" { return .function }
            if rules.memberSyntax && previous == "." { return .property }
            if language == .css && next == ":" { return .property }
            if rules.memberSyntax, language != .python, word.first?.isUppercase == true { return .type }
            return nil
        }

        private func isHeading(_ line: Substring) -> Bool {
            let start = line.drop(while: { $0 == " " || $0 == "\t" })
            let marks = start.prefix(while: { $0 == "#" }).count
            return (1...6).contains(marks) && start.dropFirst(marks).first?.isWhitespace == true
        }

        private func nextNonWhitespace(in line: Substring, after index: String.Index) -> Character? {
            line[index...].first { !$0.isWhitespace }
        }

        private func isWord(_ char: Character) -> Bool {
            char.isLetter || char.isNumber || char == "_" || char == "$"
                || ((language == .html || language == .yaml || language == .css) && char == "-")
        }

        private func isDigit(_ char: Character) -> Bool { char.isASCII && char.isNumber }

        private func numberStart(in line: Substring, at index: String.Index) -> String.Index? {
            if isDigit(line[index]) { return index }
            guard line[index] == "-", language == .json || language == .yaml || language == .css else { return nil }
            let next = line.index(after: index)
            return next < line.endIndex && isDigit(line[next]) ? next : nil
        }

        private func numberEnd(in line: Substring, from start: String.Index) -> String.Index {
            var end = line.index(after: start)
            if line[start] == "0", end < line.endIndex {
                let alphabet: String = switch line[end] {
                case "x", "X": "0123456789abcdefABCDEF"
                case "b", "B": "01"
                case "o", "O": "01234567"
                default: ""
                }
                if !alphabet.isEmpty {
                    let digits = line.index(after: end)
                    if digits < line.endIndex, alphabet.contains(line[digits]) {
                        return line[digits...].firstIndex { !alphabet.contains($0) && $0 != "_" } ?? line.endIndex
                    }
                }
            }
            func remainingDigits(from index: String.Index) -> String.Index {
                line[index...].firstIndex { !isDigit($0) && $0 != "_" } ?? line.endIndex
            }
            end = remainingDigits(from: end)
            if end < line.endIndex, line[end] == "." {
                let fraction = line.index(after: end)
                if fraction < line.endIndex, isDigit(line[fraction]) { end = remainingDigits(from: fraction) }
            }
            if end < line.endIndex, line[end] == "e" || line[end] == "E" {
                var exponent = line.index(after: end)
                if exponent < line.endIndex, line[exponent] == "+" || line[exponent] == "-" { line.formIndex(after: &exponent) }
                if exponent < line.endIndex, isDigit(line[exponent]) { end = remainingDigits(from: exponent) }
            }
            return end
        }
    }

    private struct Rules {
        let keywords: Set<String>
        var types: Set<String> = []
        var lineComment: String? = "//"
        var spans = [Span(start: "/*", end: "*/", kind: .comment, multiline: true)]
        var memberSyntax = true

        init(language: CodeLanguage) {
            var quotes = ["\"", "'"]
            var multilineQuotes: Set<String> = []
            switch language {
            case .swift:
                keywords = ["actor", "any", "as", "async", "await", "break", "case", "catch", "class", "continue", "default", "defer", "do", "else", "enum", "extension", "false", "fileprivate", "for", "func", "guard", "if", "import", "in", "init", "internal", "is", "let", "nil", "open", "private", "protocol", "public", "repeat", "return", "self", "Self", "some", "static", "struct", "super", "switch", "throw", "throws", "true", "try", "typealias", "var", "where", "while"]
                types = ["String", "Int", "UInt", "Bool", "Double", "Float", "Array", "Dictionary", "Set", "Optional", "Void", "Never"]
                quotes = ["\"\"\"", "\""]
                multilineQuotes = ["\"\"\""]
                spans[0].nested = true
            case .typescript, .javascript:
                let common: Set<String> = ["async", "await", "break", "case", "catch", "class", "const", "continue", "default", "delete", "else", "export", "extends", "false", "finally", "for", "from", "function", "if", "import", "in", "instanceof", "let", "new", "null", "of", "return", "static", "super", "switch", "this", "throw", "true", "try", "typeof", "undefined", "var", "while", "yield"]
                keywords = language == .typescript ? common.union(["as", "declare", "enum", "implements", "interface", "keyof", "namespace", "private", "protected", "public", "readonly", "satisfies", "type"]): common
                if language == .typescript { types = ["any", "bigint", "boolean", "never", "number", "object", "string", "symbol", "unknown", "void"] }
                quotes.append("`")
                multilineQuotes = ["`"]
            case .rust:
                keywords = ["as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe", "use", "where", "while"]
                types = ["bool", "char", "str", "i8", "i16", "i32", "i64", "i128", "isize", "u8", "u16", "u32", "u64", "u128", "usize", "f32", "f64"]
                quotes = ["\""]
                multilineQuotes = ["\""]
                spans[0].nested = true
            case .go:
                keywords = ["break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "false", "for", "func", "go", "goto", "if", "import", "interface", "map", "nil", "package", "range", "return", "select", "struct", "switch", "true", "type", "var"]
                types = ["any", "bool", "byte", "error", "float32", "float64", "int", "int32", "int64", "rune", "string", "uint", "uint32", "uint64"]
                quotes.append("`")
                multilineQuotes = ["`"]
            case .python:
                keywords = ["False", "None", "True", "and", "as", "assert", "async", "await", "break", "case", "class", "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "match", "nonlocal", "not", "or", "pass", "raise", "return", "self", "try", "while", "with", "yield"]
                types = ["bool", "bytes", "dict", "float", "int", "list", "set", "str", "tuple"]
                lineComment = "#"
                spans = []
                quotes = ["\"\"\"", "'''", "\"", "'"]
                multilineQuotes = ["\"\"\"", "'''"]
            case .json, .yaml:
                keywords = language == .json ? ["true", "false", "null"] : ["true", "false", "null", "yes", "no", "on", "off"]
                lineComment = language == .yaml ? "#" : nil
                spans = []
                if language == .json { quotes = ["\""] }
                memberSyntax = false
            case .bash:
                keywords = ["case", "cd", "do", "done", "echo", "elif", "else", "esac", "eval", "exec", "exit", "export", "fi", "for", "function", "if", "in", "local", "read", "return", "set", "source", "then", "trap", "unset", "until", "while"]
                lineComment = "#"
                spans = []
                quotes.append("`")
                multilineQuotes = Set(quotes)
                memberSyntax = false
            case .sql:
                keywords = ["alter", "and", "as", "begin", "between", "by", "case", "commit", "create", "delete", "distinct", "drop", "else", "end", "exists", "false", "from", "group", "having", "in", "index", "inner", "insert", "into", "is", "join", "key", "left", "limit", "not", "null", "on", "or", "order", "outer", "primary", "returning", "right", "rollback", "select", "set", "table", "then", "true", "union", "update", "values", "when", "where", "with"]
                types = ["bigint", "boolean", "date", "decimal", "integer", "int", "numeric", "text", "timestamp", "varchar"]
                lineComment = "--"
                multilineQuotes = Set(quotes)
                memberSyntax = false
            case .html:
                keywords = []
                lineComment = nil
                spans = [Span(start: "<!--", end: "-->", kind: .comment, multiline: true)]
                multilineQuotes = Set(quotes)
                memberSyntax = false
            case .css:
                keywords = ["inherit", "initial", "important", "unset"]
                lineComment = nil
                memberSyntax = false
            case .markdown:
                keywords = []
                lineComment = nil
                spans = [Span(start: "<!--", end: "-->", kind: .comment, multiline: true)]
                quotes = ["```", "``", "`"]
                memberSyntax = false
            case .diff, .plain:
                keywords = []
            }
            spans += quotes.map { quote in
                let escapes = language != .sql && language != .html && language != .markdown
                    && !(language == .go && quote == "`") && !((language == .yaml || language == .bash) && quote == "'")
                return Span(start: quote, end: quote, multiline: multilineQuotes.contains(quote), escapes: escapes,
                            doubledEnd: language == .sql || (language == .yaml && quote == "'"))
            }
        }
    }
}
