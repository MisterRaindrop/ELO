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
                    // A wide header followed by many sparse rows must not allocate
                    // a rectangular matrix of padding. Supply empty cells on display.
                    rows.append(cells.count > headers.count ? Array(cells.prefix(headers.count)) : cells)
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

enum ChatMarkdownStyle: Sendable {
    case body, compact, inherited
}

struct ChatMarkdownView: View {
    let source: String
    // File previews, issues, knowledge entries and the terminal theme share this
    // renderer. Only conversation rows opt in to the chat reading styles.
    var style: ChatMarkdownStyle = .inherited
    var onOpenURL: ((URL) -> Void)? = nil
    var onOpenFile: ((String) -> Void)? = nil
    var onOpenCitation: ((FileCitation) -> Void)? = nil
    @Environment(\.openURL) private var openURL
    @Environment(\.moshiPalette) private var palette

    private struct Request: Equatable {
        let source: String
        let dark: Bool
    }
    @State private var prepared: (Request, ChatRenderedDocument)?

    var body: some View {
        let key = Request(source: source, dark: palette.dark)
        let current = prepared?.0 == key ? prepared?.1 : ChatMarkdownCache.shared.cachedDocument(for: source, dark: key.dark)
        if let current {
            document(current)
        } else {
            // A recycled cell can change text or theme before a worker returns.
            Color.clear.frame(height: 66).accessibilityHidden(true)
                .task(id: key) {
                    guard let result = await ChatMarkdownCache.shared.prepareDocument(for: key.source, dark: key.dark),
                          !Task.isCancelled else { return }
                    prepared = (key, result)
                }
        }
    }

    private func document(_ rendered: ChatRenderedDocument) -> some View {
        VStack(alignment: .leading, spacing: ChatTypography.paragraphSpacing) {
            ForEach(rendered.blocks.indices, id: \.self) { index in
                blockView(rendered, at: index)
            }
            if !rendered.mediaLinks.isEmpty {
                let visibleMedia = ChatRenderBudget.inlineMedia(rendered.mediaLinks)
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

    @ViewBuilder private func blockView(_ document: ChatRenderedDocument, at index: Int) -> some View {
        switch document.blocks[index] {
        case .prose(let blocks):
            if style == .body {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(blocks.indices, id: \.self) { offset in
                        ChatProseBlockView(block: blocks[offset], first: index == 0 && offset == 0,
                                           last: offset == blocks.count - 1)
                    }
                }
                .foregroundStyle(palette.ink)
                .tint(palette.link)
            } else if case .prose(let text) = document.segments[index] {
                inheritedText(text).frame(maxWidth: .infinity, alignment: .leading)
            }
        case .code(let language, let value):
            HighlightedCodeCard(language: language, value: value)
        case .table(let headers, let rows):
            ChatTableCard(headers: headers, rows: rows)
        }
    }

    private func inheritedText(_ text: AttributedString) -> Text {
        guard style == .compact else { return Text(text) }
        // Even a Markdown heading inside a thinking disclosure stays a footnote.
        var compact = text
        compact.swiftUI.font = nil
        return Text(compact).font(.footnote).foregroundStyle(palette.secondary)
    }

    static func linkified(_ source: String) -> AttributedString {
        ChatMarkdownCache.shared.linkified(for: source)
    }
}

/// Keep cached inline Markdown independent of Dynamic Type and appearance. Assign
/// the actual face for bold/italic/code, then let SwiftUI handle link interaction.
struct ChatInlineText: View {
    let text: AttributedString
    let style: ChatTypography
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Text(styledText)
            .font(style.font(for: typeSize))
            .tracking(style.tracking)
            .lineSpacing(style.lineSpacing)
    }

    private var styledText: AttributedString {
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(typeSize))
        var output = text
        for run in text.runs {
            let intent = run.inlinePresentationIntent ?? []
            if !intent.intersection([.code, .stronglyEmphasized, .emphasized]).isEmpty {
                output[run.range].swiftUI.font = Font(style.uiFont(compatibleWith: traits, intent: intent))
                output[run.range].inlinePresentationIntent = intent.subtracting([.code, .stronglyEmphasized, .emphasized])
            }
            if intent.contains(.code) {
                output[run.range].swiftUI.backgroundColor = palette.fill
                output[run.range].swiftUI.foregroundColor = palette.ink
                output[run.range].swiftUI.tracking = 0
            }
            if run.link != nil {
                output[run.range].swiftUI.foregroundColor = palette.link
                output[run.range].swiftUI.underlineStyle = .init(color: palette.ink.opacity(0.32))
            }
        }
        return output
    }
}

private struct ChatProseBlockView: View {
    let block: ChatRenderedProseBlock
    let first: Bool
    let last: Bool
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.moshiPalette) private var palette

    private var style: ChatTypography { block.typography }

    var body: some View {
        content
            .frame(maxWidth: .infinity, alignment: .leading)
            // TextKit adds the incoming line spacing once across a paragraph break.
            // Separate SwiftUI Text views only apply line spacing within each view.
            .padding(.top, first ? 0 : style.before + style.lineSpacing)
            .padding(.bottom, last ? 0 : style.after)
    }

    @ViewBuilder private var content: some View {
        switch block {
        case .paragraph(let text):
            ChatInlineText(text: text, style: style)
        case .heading(_, let text):
            ChatInlineText(text: text, style: style).accessibilityAddTraits(.isHeader)
        case .list(let items):
            VStack(alignment: .leading, spacing: style.lineSpacing + ChatTypography.listItemSpacing) {
                ForEach(items.indices, id: \.self) { index in
                    listRow(items[index])
                }
            }
        case .quote(let lines):
            VStack(alignment: .leading, spacing: style.lineSpacing) {
                ForEach(lines.indices, id: \.self) { index in
                    let line = lines[index]
                    ChatInlineText(text: line.characters.isEmpty ? AttributedString("\u{200B}") : line,
                                   style: style)
                }
            }
            .foregroundStyle(palette.secondary)
            .padding(.leading, ChatTypography.quoteIndent)
            .overlay(alignment: .leading) {
                RoundedRectangle(cornerRadius: 1.5).fill(palette.line).frame(width: 2.5)
            }
        case .rule:
            Divider().frame(height: 0.5).overlay(palette.line)
        }
    }

    private func listRow(_ item: ChatRenderedListItem) -> some View {
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(typeSize))
        let marker = ChatTypography.listMarker(item.marker, depth: item.depth, compatibleWith: traits)
        return HStack(alignment: .firstTextBaseline, spacing: 0) {
            Text(item.marker)
                .font(Font(marker.font))
                .foregroundStyle(palette.secondary)
                .frame(width: marker.width, alignment: .leading)
            ChatInlineText(text: item.text, style: style)
        }
        .padding(.leading, marker.indent)
    }
}

/// The preview and the cache warmer must agree about the work done for each card.
enum ChatRenderBudget {
    static let tableRows = 12
    static let tableColumns = 8
    static let tableCells = (tableRows + 1) * tableColumns
    static let tableCellsPerWindow = tableCells * 3
    static let highlightedBytes = 64 * 1024
    static let diagramBytes = 32 * 1024

    static func inlineMedia(_ media: [CachedMediaLink]) -> [CachedMediaLink] {
        var videos = 2, pdfs = 1
        var result: [CachedMediaLink] = []
        for link in media {
            if link.isVideo, videos > 0 { videos -= 1 }
            else if !link.isVideo, pdfs > 0 { pdfs -= 1 }
            else { continue }
            result.append(link)
            if videos + pdfs == 0 { break }
        }
        return result
    }
}

private struct ChatTableCard: View {
    let headers: [String]
    let rows: [[String]]
    @Environment(\.moshiPalette) private var palette
    @State private var expanded = false
    @State private var selection: IndexPath?

    var body: some View {
        ScrollView(.horizontal) {
            Grid(alignment: .leading, horizontalSpacing: 1, verticalSpacing: 1) {
                tableRow(headers, header: true)
                ForEach(rows.indices.prefix(ChatRenderBudget.tableRows), id: \.self) { index in
                    tableRow(rows[index], header: false)
                }
            }
            .background(palette.ink.opacity(0.18))
        }
        .accessibilityLabel("Markdown 表格")
        if rows.count > ChatRenderBudget.tableRows || headers.count > ChatRenderBudget.tableColumns {
            Button { expanded = true } label: {
                Label("展开完整表格（\(rows.count) 行 × \(headers.count) 列）", systemImage: "tablecells")
                    .font(.subheadline).frame(minHeight: 44)
            }
            .accessibilityIdentifier("markdown.table.expand")
            .sheet(isPresented: $expanded, onDismiss: { selection = nil }) {
                NavigationStack {
                    ChatTableViewport(headers: headers, rows: rows, palette: palette) { selection = $0 }
                        .navigationTitle("表格 · \(rows.count) × \(headers.count)")
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar { Button("完成") { expanded = false } }
                        .navigationDestination(item: $selection) { path in
                            let column = headers.indices.contains(path.item) ? headers[path.item] : ""
                            let value = ChatTableViewport.text(at: path, headers: headers, rows: rows)
                            ScrollView {
                                Text(ChatMarkdownView.linkified(value))
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading).padding()
                            }
                            .navigationTitle(path.section == 0 ? "表头" : "第 \(path.section) 行 · \(column)")
                        }
                }
            }
        }
    }

    private func tableRow(_ cells: [String], header: Bool) -> some View {
        GridRow {
            ForEach(headers.indices.prefix(ChatRenderBudget.tableColumns), id: \.self) { index in
                Text(ChatMarkdownView.linkified(cells.indices.contains(index) ? cells[index] : "")).font(.caption).fontWeight(header ? .semibold : .regular)
                    .frame(minWidth: 80, maxWidth: 220, alignment: .leading).padding(8)
                    .background(palette.card)
            }
        }
    }
}

/// Fixed-size tiles let UIKit calculate the visible rectangle in constant time
/// without measuring, creating or retaining views for offscreen rows or columns.
final class ChatTableLayout: UICollectionViewLayout {
    var rows = 0
    var columns = 0
    var tile = CGSize(width: 184, height: 76)

    override var collectionViewContentSize: CGSize {
        CGSize(width: CGFloat(columns) * tile.width, height: CGFloat(rows) * tile.height)
    }

    override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
        let visible = rect.intersection(CGRect(origin: .zero, size: collectionViewContentSize))
        guard !visible.isEmpty else { return [] }
        let first = max(0, Int(floor(visible.minX / tile.width)))
        let last = min(columns, Int(ceil(visible.maxX / tile.width)))
        let top = max(0, Int(floor(visible.minY / tile.height)))
        let bottom = min(rows, Int(ceil(visible.maxY / tile.height)))
        var result: [UICollectionViewLayoutAttributes] = []
        for row in top..<bottom {
            for column in first..<last {
                if let item = layoutAttributesForItem(at: IndexPath(item: column, section: row)) { result.append(item) }
            }
        }
        return result
    }

    override func layoutAttributesForItem(at path: IndexPath) -> UICollectionViewLayoutAttributes? {
        guard path.section < rows, path.item < columns else { return nil }
        let result = UICollectionViewLayoutAttributes(forCellWith: path)
        result.frame = CGRect(x: CGFloat(path.item) * tile.width, y: CGFloat(path.section) * tile.height,
                              width: tile.width - 1, height: tile.height - 1)
        return result
    }
}

private struct ChatTableViewport: UIViewRepresentable {
    let headers: [String]
    let rows: [[String]]
    let palette: Palette
    let select: (IndexPath) -> Void
    @ScaledMetric(relativeTo: .body) private var tileHeight: CGFloat = 88
    @ScaledMetric(relativeTo: .body) private var tileWidth: CGFloat = 184

    init(headers: [String], rows: [[String]], palette: Palette, select: @escaping (IndexPath) -> Void) {
        self.headers = headers
        self.rows = rows
        self.palette = palette
        self.select = select
    }

    static func text(at path: IndexPath, headers: [String], rows: [[String]]) -> String {
        guard headers.indices.contains(path.item) else { return "" }
        if path.section == 0 { return headers[path.item] }
        let index = path.section - 1
        guard rows.indices.contains(index), rows[index].indices.contains(path.item) else { return "" }
        return rows[index][path.item]
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UICollectionView {
        let view = UICollectionView(frame: .zero, collectionViewLayout: ChatTableLayout())
        view.dataSource = context.coordinator
        view.delegate = context.coordinator
        view.register(UICollectionViewCell.self, forCellWithReuseIdentifier: "cell")
        view.accessibilityIdentifier = "markdown.table.viewport"
        return view
    }

    func updateUIView(_ view: UICollectionView, context: Context) {
        context.coordinator.parent = self
        guard let layout = view.collectionViewLayout as? ChatTableLayout else { return }
        layout.rows = rows.count + 1
        layout.columns = headers.count
        layout.tile = CGSize(width: tileWidth, height: tileHeight)
        view.backgroundColor = UIColor(palette.line)
        layout.invalidateLayout()
        view.reloadData()
    }

    @MainActor final class Coordinator: NSObject, UICollectionViewDataSource, UICollectionViewDelegate {
        var parent: ChatTableViewport
        init(_ parent: ChatTableViewport) { self.parent = parent }
        func numberOfSections(in collectionView: UICollectionView) -> Int { parent.rows.count + 1 }
        func collectionView(_ view: UICollectionView, numberOfItemsInSection section: Int) -> Int { parent.headers.count }

        func collectionView(_ view: UICollectionView, cellForItemAt path: IndexPath) -> UICollectionViewCell {
            let cell = view.dequeueReusableCell(withReuseIdentifier: "cell", for: path)
            let header = path.section == 0
            let text = ChatTableViewport.text(at: path, headers: parent.headers, rows: parent.rows)
            let palette = parent.palette
            cell.backgroundColor = UIColor(header ? palette.fill : palette.card)
            cell.contentConfiguration = UIHostingConfiguration {
                Text(ChatMarkdownView.linkified(text)).font(.body.weight(header ? .semibold : .regular))
                    .lineLimit(3).foregroundStyle(palette.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .allowsHitTesting(false)
            }.margins(.all, 8)
            cell.isAccessibilityElement = true
            cell.accessibilityLabel = header ? text : "第 \(path.section) 行，\(parent.headers[path.item])，\(text)"
            cell.accessibilityTraits = .button
            cell.accessibilityHint = "查看完整单元格"
            return cell
        }

        func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
            collectionView.deselectItem(at: indexPath, animated: false)
            parent.select(indexPath)
        }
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
                if special != nil && value.utf8.count <= ChatRenderBudget.diagramBytes {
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
        guard text.utf8.count <= ChatRenderBudget.highlightedBytes else { return AttributedString(text) }
        return ChatMarkdownCache.shared.highlightedCode(for: text, language: language, dark: palette.dark)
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
            """, style: .body)
            .padding()
        }
    }
}
#endif
