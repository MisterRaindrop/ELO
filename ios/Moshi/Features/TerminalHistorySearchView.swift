import SwiftUI

/// Read-only tmux capture, separate from Ghostty's live scrollback. Render a
/// bounded page instead of laying out 20,000 terminal lines in one Text view.
struct TerminalHistorySearchView: View {
    let text: String
    var done: () -> Void
    @State private var query = ""
    @State private var page = 0
    private let pageSize = 200
    private var lines: [(offset: Int, element: String)] {
        let all = String(text.suffix(2_000_000)).components(separatedBy: "\n").enumerated().map { (offset: $0.offset, element: $0.element) }
        return query.isEmpty ? all : all.filter { $0.element.localizedCaseInsensitiveContains(query) }
    }
    var body: some View {
        let matches = lines
        let pages = max(1, (matches.count + pageSize - 1) / pageSize)
        let current = min(page, pages - 1)
        List {
            Section {
                Text("主机 tmux 历史 · 只读快照").font(.caption).foregroundStyle(.secondary)
                HStack {
                    Button("上一页") { page = max(0, current - 1) }.disabled(current == 0)
                    Spacer()
                    Text("\(current + 1) / \(pages)").font(.caption)
                    Spacer()
                    Button("下一页") { page = min(pages - 1, current + 1) }.disabled(current == pages - 1)
                }.buttonStyle(.borderless)
            }
            ForEach(Array(matches.dropFirst(current * pageSize).prefix(pageSize)), id: \.offset) { line in
                HStack(alignment: .top, spacing: 10) {
                    Text("\(line.offset + 1)").font(.caption2).foregroundStyle(.secondary).frame(width: 40, alignment: .trailing)
                    Text(line.element.isEmpty ? " " : line.element).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                }.listRowSeparator(.hidden)
            }
        }.listStyle(.plain).searchable(text: $query, prompt: "搜索历史内容")
            .onChange(of: query) { _, _ in page = 0 }
            .onAppear { page = max(0, (lines.count - 1) / pageSize) }
            .navigationTitle("终端历史").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("完成", action: done) }
    }
}
