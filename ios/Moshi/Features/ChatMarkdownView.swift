import SwiftUI
import UIKit
import WebKit
import MoshiCore

struct ChatMarkdownListItem: Equatable {
    let marker: String
    let text: String
    let depth: Int
}

struct ChatMarkdownDocument {
    enum Block: Equatable {
        case paragraph(String)
        case heading(Int, String)
        case list([ChatMarkdownListItem])
        case quote(String)
        case code(String, String)
        case table([String], [[String]])
        case rule
    }

    let blocks: [Block]

    init(_ source: String) {
        let lines = source.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")
        var result: [Block] = []
        var index = 0
        while index < lines.count {
            let line = lines[index]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty { index += 1; continue }

            if let fence = Self.fenceStart(trimmed) {
                index += 1
                var body: [String] = []
                while index < lines.count && !Self.closesFence(lines[index], fence) {
                    body.append(lines[index]); index += 1
                }
                if index < lines.count { index += 1 }
                result.append(.code(fence.language, body.joined(separator: "\n")))
                continue
            }
            if let heading = Self.heading(trimmed) {
                result.append(.heading(heading.level, heading.text)); index += 1; continue
            }
            if Self.isRule(trimmed) { result.append(.rule); index += 1; continue }
            if index + 1 < lines.count, let headers = Self.tableHeaders(line, lines[index + 1]) {
                index += 2
                var rows: [[String]] = []
                while index < lines.count && lines[index].contains("|") && !lines[index].trimmingCharacters(in: .whitespaces).isEmpty {
                    let cells = Self.tableCells(lines[index])
                    rows.append(Array((cells + Array(repeating: "", count: max(0, headers.count - cells.count))).prefix(headers.count)))
                    index += 1
                }
                result.append(.table(headers, rows)); continue
            }
            if trimmed.hasPrefix(">") {
                var quoted: [String] = []
                while index < lines.count {
                    let next = lines[index].trimmingCharacters(in: .whitespaces)
                    guard next.hasPrefix(">") else { break }
                    quoted.append(String(next.dropFirst()).trimmingCharacters(in: .whitespaces))
                    index += 1
                }
                result.append(.quote(quoted.joined(separator: "\n"))); continue
            }
            if let first = Self.listItem(line) {
                var items = [first]
                index += 1
                while index < lines.count, let item = Self.listItem(lines[index]) {
                    items.append(item); index += 1
                }
                result.append(.list(items)); continue
            }
            var paragraph = [line]
            index += 1
            while index < lines.count && !lines[index].trimmingCharacters(in: .whitespaces).isEmpty
                    && !Self.startsBlock(lines, at: index) {
                paragraph.append(lines[index]); index += 1
            }
            result.append(.paragraph(paragraph.joined(separator: "\n")))
        }
        blocks = result
    }

    private static func startsBlock(_ lines: [String], at index: Int) -> Bool {
        let trimmed = lines[index].trimmingCharacters(in: .whitespaces)
        return fenceStart(trimmed) != nil || heading(trimmed) != nil || isRule(trimmed)
            || trimmed.hasPrefix(">") || listItem(lines[index]) != nil
            || (index + 1 < lines.count && tableHeaders(lines[index], lines[index + 1]) != nil)
    }

    private static func heading(_ line: String) -> (level: Int, text: String)? {
        let count = line.prefix(while: { $0 == "#" }).count
        guard (1...6).contains(count), line.dropFirst(count).first == " " else { return nil }
        return (count, String(line.dropFirst(count + 1)).trimmingCharacters(in: .whitespaces))
    }

    private static func isRule(_ line: String) -> Bool {
        guard let mark = line.first, mark == "-" || mark == "*" || mark == "_" else { return false }
        var count = 0
        for char in line where !char.isWhitespace {
            guard char == mark else { return false }
            count += 1
        }
        return count >= 3
    }

    private static func fenceStart(_ line: String) -> (mark: Character, count: Int, language: String)? {
        guard let mark = line.first, mark == "`" || mark == "~" else { return nil }
        let count = line.prefix(while: { $0 == mark }).count
        guard count >= 3 else { return nil }
        return (mark, count, String(line.dropFirst(count)).trimmingCharacters(in: .whitespaces))
    }

    private static func closesFence(_ line: String, _ fence: (mark: Character, count: Int, language: String)) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        let count = trimmed.prefix(while: { $0 == fence.mark }).count
        return count >= fence.count && trimmed.dropFirst(count).allSatisfy(\.isWhitespace)
    }

    private static func listItem(_ line: String) -> ChatMarkdownListItem? {
        let content = line.drop(while: { $0 == " " || $0 == "\t" })
        let depth = min(3, line.distance(from: line.startIndex, to: content.startIndex) / 2)
        guard let first = content.first else { return nil }
        if ["-", "+", "*"].contains(first), content.dropFirst().first == " " {
            return .init(marker: "•", text: String(content.dropFirst(2)), depth: depth)
        }
        let digits = content.prefix(while: \.isNumber)
        guard !digits.isEmpty, digits.count <= 6,
              let delimiter = content.dropFirst(digits.count).first, delimiter == "." || delimiter == ")",
              content.dropFirst(digits.count + 1).first == " " else { return nil }
        return .init(marker: "\(digits).", text: String(content.dropFirst(digits.count + 2)), depth: depth)
    }

    private static func tableHeaders(_ line: String, _ separator: String) -> [String]? {
        guard line.contains("|"), separator.contains("|") else { return nil }
        let headers = tableCells(line)
        let rules = tableCells(separator)
        guard !headers.isEmpty, headers.count == rules.count,
              rules.allSatisfy({ cell in
                  let dashes = cell.filter { $0 == "-" }
                  return dashes.count >= 3 && cell.allSatisfy({ $0 == "-" || $0 == ":" })
              }) else { return nil }
        return headers
    }

    private static func tableCells(_ line: String) -> [String] {
        var cells: [String] = []
        var cell = ""
        var escaped = false
        for character in line {
            if escaped {
                if character != "|" { cell.append("\\") }
                cell.append(character); escaped = false
            } else if character == "\\" { escaped = true }
            else if character == "|" { cells.append(cell); cell = "" }
            else { cell.append(character) }
        }
        if escaped { cell.append("\\") }
        cells.append(cell)
        if line.trimmingCharacters(in: .whitespaces).hasPrefix("|") { cells.removeFirst() }
        if line.trimmingCharacters(in: .whitespaces).hasSuffix("|") { cells.removeLast() }
        return cells.map { $0.trimmingCharacters(in: .whitespaces) }
    }
}

struct ChatMarkdownView: View {
    let source: String
    var onOpenURL: ((URL) -> Void)? = nil
    var onOpenFile: ((String) -> Void)? = nil
    var onOpenCitation: ((FileCitation) -> Void)? = nil
    @Environment(\.openURL) private var openURL
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        let rendered = ChatMarkdownCache.shared.renderedDocument(for: source, dark: palette.dark)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(rendered.segments.indices, id: \.self) { index in
                segmentView(rendered.segments[index])
            }
            if !rendered.mediaLinks.isEmpty {
                let visibleMedia = rendered.mediaLinks.prefix(3)
                ForEach(visibleMedia, id: \.self) { media in
                    InlineMediaCard(url: media.url, title: media.title, kind: media.isVideo ? .video : .pdf)
                }
            }
            if !rendered.citations.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(rendered.citations.prefix(8)) { citation in
                            Button {
                                MoshiHaptics.play(.selection)
                                if let onOpenCitation {
                                    onOpenCitation(citation)
                                } else if let onOpenFile {
                                    onOpenFile(citation.path)
                                } else {
                                    MoshiDeepLinkRouter.shared.enqueue(
                                        .fileCitation(hostID: nil, path: citation.path, line: citation.startLine)
                                    )
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    MoshiFileTypeIcon(path: citation.path, isDirectory: false, size: 13)
                                    Text(citation.displayLabel)
                                        .font(.caption2.monospaced().weight(.medium))
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(palette.fill, in: Capsule())
                                .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.6))
                                .foregroundStyle(palette.ink)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .environment(\.openURL, OpenURLAction { url in
            let link = ChatLink(url: url)
            if let onOpenCitation, let citation = FileCitationParser.linkedCitation(for: url) {
                onOpenCitation(citation)
                return .handled
            }
            if case .file(let path) = link, let onOpenFile {
                onOpenFile(path)
                return .handled
            }
            if let onOpenURL, let link {
                switch link {
                case .localWeb, .publicWeb: onOpenURL(url); return .handled
                case .file: break
                }
            }
            guard link != nil || url.scheme == "mailto" else { return .discarded }
            openURL(url)
            return .handled
        })
    }

    @ViewBuilder private func segmentView(_ segment: ChatRenderedSegment) -> some View {
        switch segment {
        case .prose(let attributed):
            Text(attributed)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .code(let language, let value):
            HighlightedCodeCard(language: language, value: value)
        case .table(let headers, let rows):
            ScrollView(.horizontal) {
                Grid(alignment: .leading, horizontalSpacing: 1, verticalSpacing: 1) {
                    tableRow(headers, header: true)
                    ForEach(rows.indices, id: \.self) { index in tableRow(rows[index], header: false) }
                }.background(palette.ink.opacity(0.18))
            }.accessibilityLabel("Markdown 表格")
        }
    }

    private func tableRow(_ cells: [String], header: Bool) -> some View {
        GridRow {
            ForEach(cells.indices, id: \.self) { index in
                inline(cells[index]).font(.caption).fontWeight(header ? .semibold : .regular)
                    .frame(minWidth: 80, maxWidth: 220, alignment: .leading).padding(8)
                    .background(palette.card)
            }
        }
    }

    private func inline(_ source: String) -> Text {
        Text(Self.linkified(source))
    }

    static func linkified(_ source: String) -> AttributedString {
        ChatMarkdownCache.shared.linkified(for: source)
    }
}

/// Syntax-highlighted code card powered by `CodeHighlighter`, with expandable Mermaid/Math cards.
private struct HighlightedCodeCard: View {
    let language: String
    let value: String
    @Environment(\.moshiPalette) private var palette
    @State private var copied = false
    @State private var showFullPreview = false
    @State private var expanded = false

    private var special: SpecialMarkdownBlock? {
        SpecialMarkdownBlock(language: language, content: value)
    }

    var body: some View {
        let preview = ChatMarkdownCache.shared.codePreview(for: value)
        let displayed = preview.shouldCollapse && !expanded ? preview.preview : value

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                if case .mermaid = special {
                    Label("Mermaid 图表", systemImage: "point.3.connected.trianglepath.dotted")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.ink)
                } else if case .math = special {
                    Label("公式", systemImage: "function")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.ink)
                } else {
                    Text(language.isEmpty ? "代码" : language)
                        .font(.caption2.monospaced())
                        .foregroundStyle(palette.secondary)
                }
                Spacer()
                if special != nil {
                    Button(showFullPreview ? "收起" : "渲染预览") {
                        showFullPreview.toggle()
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.link)
                    .buttonStyle(.plain)
                }
                Button {
                    UIPasteboard.general.string = value
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.5))
                        copied = false
                    }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption)
                        .foregroundStyle(copied ? palette.ok : palette.secondary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("复制代码")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)

            Divider().overlay(palette.line)

            ScrollView(.horizontal) {
                Text(highlightedAttributedString(for: displayed))
                    .font(.system(.footnote, design: .monospaced))
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(10)
            }

            if preview.shouldCollapse {
                Divider().overlay(palette.line)
                Button {
                    expanded.toggle()
                } label: {
                    HStack(spacing: 4) {
                        Text(expanded ? "收起代码" : "展开全部代码（共 \(preview.totalLines) 行）")
                            .font(.caption2.weight(.semibold))
                        Image(systemName: expanded ? "chevron.up" : "chevron.down")
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(palette.link)
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .background(palette.codeBackground, in: .rect(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(palette.line, lineWidth: 0.5))
        .sheet(isPresented: $showFullPreview) {
            NavigationStack {
                Group {
                    if let special {
                        let html = switch special {
                        case .mermaid(let src): DiagramHTMLBuilder.mermaidHTML(source: src, dark: palette.dark)
                        case .math(let src): DiagramHTMLBuilder.mathHTML(source: src, dark: palette.dark)
                        }
                        OfflineDiagramWebView(html: html)
                            .ignoresSafeArea(edges: .bottom)
                    } else {
                        ScrollView([.horizontal, .vertical]) {
                            Text(highlightedAttributedString(for: value))
                                .font(.system(.callout, design: .monospaced))
                                .padding(16)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
                .background(palette.background)
                .navigationTitle(specialTitle)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("完成") { showFullPreview = false } }
                    ToolbarItem(placement: .primaryAction) {
                        Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = value }
                    }
                }
            }
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
        }
    }

    private var specialTitle: String {
        switch special {
        case .mermaid: "Mermaid 图表"
        case .math: "数学公式"
        case nil: language.isEmpty ? "代码" : language
        }
    }

    private func highlightedAttributedString(for text: String) -> AttributedString {
        ChatMarkdownCache.shared.highlightedCode(for: text, language: language, dark: palette.dark)
    }
}

/// Offline self-contained WKWebView rendering SVG Mermaid diagrams and formatted Math blocks.
private struct OfflineDiagramWebView: UIViewRepresentable {
    let html: String

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.maximumZoomScale = 4.0
        webView.scrollView.minimumZoomScale = 0.5
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        if context.coordinator.lastHTML != html {
            context.coordinator.lastHTML = html
            webView.loadHTMLString(html, baseURL: nil)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }
    final class Coordinator { var lastHTML: String? }
}

#if DEBUG
struct ChatMarkdownTestHost: View {
    var body: some View {
        ScrollView {
            ChatMarkdownView(source: """
            # 技术方案

            **WAL** 保证恢复，详情见 [文档](https://example.com/docs)。

            - 记录日志
            - 刷新页面

            > 先验证外部结果。

            | 列名 | 说明 |
            | --- | --- |
            | LSN | 日志位置 |

            ```sql
            SELECT 1;
            ```

            ```mermaid
            A --> B
            ```
            """)
            .padding()
        }
    }
}
#endif
