import SwiftUI
import MoshiCore

/// Collapses runs of 3+ completed tool calls into a one-line summary from `AgentSessionModel`.
struct CollapsibleToolGroupCard: View {
    let entries: [AgentTranscriptEntry]
    let summary: ChatToolGroupSummary?
    let working: Bool
    let openFile: (String) -> Void
    var onAttachReview: ((ComposerContextAttachment) -> Void)? = nil
    var onQuickPrompt: ((String) -> Void)? = nil
    @Environment(\.moshiPalette) private var palette
    @State private var expandedOverride: Bool?

    private var isExpanded: Bool {
        expandedOverride ?? (entries.count < 3 || summary?.isRunning == true)
    }

    var body: some View {
        VStack(spacing: 0) {
            if entries.count >= 3, let summary {
                Button {
                    withAnimation(.snappy(duration: 0.2)) {
                        expandedOverride = !isExpanded
                    }
                } label: {
                    HStack(spacing: 8) {
                        if summary.isRunning {
                            ProgressView().controlSize(.mini).tint(palette.working)
                        } else {
                            Image(systemName: summary.hasError ? "exclamationmark.triangle.fill" : "wrench.and.screwdriver")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(summary.hasError ? palette.bad : palette.secondary)
                        }
                        Text(summary.label)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text("\(entries.count)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(palette.secondary)
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(palette.secondary)
                            .rotationEffect(.degrees(isExpanded ? 90 : 0))
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }

            if isExpanded || entries.count < 3 {
                if entries.count >= 3 {
                    Rectangle().fill(palette.line2).frame(height: 0.5)
                }
                ForEach(entries.indices, id: \.self) { index in
                    let entry = entries[index]
                    if index > 0 { Rectangle().fill(palette.line2).frame(height: 0.5) }
                    ToolCallCard(
                        entry: entry,
                        running: entry.result == nil && working,
                        previewFile: openFile,
                        onAttachReview: onAttachReview,
                        onQuickPrompt: onQuickPrompt
                    )
                }
            }
        }
        .background(palette.card, in: .rect(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(palette.line, lineWidth: 0.5))
    }
}

/// A tool call read as what it did: the command, the file change with its
/// line counts, or the path it read. Raw input stays one tap away.
struct ToolCallCard: View {
    let entry: AgentTranscriptEntry
    let running: Bool
    var previewFile: ((String) -> Void)? = nil
    var onAttachReview: ((ComposerContextAttachment) -> Void)? = nil
    var onQuickPrompt: ((String) -> Void)? = nil
    @Environment(\.moshiPalette) private var palette
    @State private var expanded = false
    private var summary: AgentToolSummary { AgentToolSummary(name: entry.name, input: entry.text) }
    private var title: String { entry.name.isEmpty ? "工具调用" : entry.name }
    private var symbol: String {
        switch summary.kind {
        case .command: ">_"; case .edit: "✎"; case .read: "▤"; case .search: "⌕"; case .other: "◆"
        }
    }

    var body: some View {
        let summary = summary
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(.snappy) { expanded.toggle() } } label: {
                HStack(spacing: 8) {
                    Group {
                        if running { ProgressView().controlSize(.mini) }
                        else if entry.failed { Image(systemName: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(palette.bad) }
                        else { Text(symbol).foregroundStyle(palette.secondary) }
                    }.frame(width: 20, alignment: .leading)
                    Text(title).fontWeight(.bold).layoutPriority(1)
                    if !summary.detail.isEmpty, summary.detail != entry.text || summary.kind == .command {
                        Text(summary.detail).foregroundStyle(palette.secondary).lineLimit(1).truncationMode(.middle)
                    }
                    Spacer(minLength: 4)
                    if summary.kind == .edit && summary.added + summary.removed > 0 {
                        HStack(spacing: 4) {
                            Text("+\(summary.added)").foregroundStyle(palette.ok)
                            Text("−\(summary.removed)").foregroundStyle(palette.bad)
                        }.fontWeight(.semibold)
                    }
                    Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(palette.faint)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }.font(.caption.monospaced()).contentShape(Rectangle())
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(title).accessibilityValue(summary.detail)
            }.buttonStyle(.plain).padding(.horizontal, 12).padding(.vertical, 10)
            if let previewFile {
                ToolFilePreviewButton(entry: entry, open: previewFile)
                    .padding(.leading, 40)
            }
            if expanded {
                VStack(alignment: .leading, spacing: 8) {
                    switch summary.kind {
                    case .command:
                        Text("$ " + summary.detail).font(.caption.monospaced()).textSelection(.enabled)
                    case .edit where !summary.diff.isEmpty:
                        DiffBlock(
                            lines: summary.diff,
                            truncated: summary.diffTruncated,
                            defaultFilePath: entry.previewFilePath ?? summary.detail,
                            onAttachReview: onAttachReview,
                            onQuickPrompt: onQuickPrompt
                        )
                        .id(summary.diff)
                    default:
                        Text(entry.text).font(.caption.monospaced()).textSelection(.enabled)
                    }
                    if let result = entry.result {
                        Rectangle().fill(palette.line).frame(height: 0.5)
                        Text(result).font(.caption.monospaced()).foregroundStyle(entry.failed ? palette.bad : palette.ink).textSelection(.enabled)
                    }
                }.padding(12).frame(maxWidth: .infinity, alignment: .leading).background(palette.codeBackground)
            }
        }
        .overlay(alignment: .leading) { if entry.failed { Rectangle().fill(palette.bad).frame(width: 2) } }
    }
}

private struct ToolFilePreviewButton: View {
    let entry: AgentTranscriptEntry
    let open: (String) -> Void
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        if let path = entry.previewFilePath {
            Button { open(path) } label: {
                Label("预览文件", systemImage: "doc.text.magnifyingglass")
                    .font(.caption2.weight(.semibold)).foregroundStyle(palette.link)
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(palette.link.opacity(0.12), in: Capsule())
            }.buttonStyle(.plain).padding(.bottom, 6)
                .accessibilityHint(Text(path))
        }
    }
}

private struct DiffBlock: View {
    let lines: [AgentDiffLine]
    let truncated: Bool
    var defaultFilePath: String = ""
    var onAttachReview: ((ComposerContextAttachment) -> Void)? = nil
    var onQuickPrompt: ((String) -> Void)? = nil
    @Environment(\.moshiPalette) private var palette
    @State private var selectionAnchor: Int?
    @State private var selectionRange: ClosedRange<Int>?
    @State private var showCommentSheet = false
    @State private var reviewComment = ""

    private var interactive: Bool { onAttachReview != nil }

    private var reviewSection: (path: String, rows: Range<Int>)? {
        if selectionRange == nil && lines.filter({ $0.kind == .file }).count > 1 { return nil }
        guard let section = InlineDiffReviewHelper.fileSection(at: selectionRange?.lowerBound ?? 0, in: lines) else { return nil }
        let path = section.path ?? defaultFilePath
        guard !path.isEmpty else { return nil }
        return (path, section.rows)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lines.enumerated()), id: \.offset) { idx, line in
                switch line.kind {
                case .file:
                    Label(line.text, systemImage: "doc").font(.caption.weight(.semibold)).padding(.vertical, 4)
                case .added:
                    selectableRow(index: idx, sign: "+", text: line.text, color: palette.ok)
                case .removed:
                    selectableRow(index: idx, sign: "−", text: line.text, color: palette.bad)
                case .context:
                    selectableRow(index: idx, sign: " ", text: line.text, color: nil)
                }
            }
            if truncated {
                Text("改动较长，只显示前 \(AgentToolSummary.diffLimit) 行。")
                    .font(.caption2)
                    .foregroundStyle(palette.secondary)
                    .padding(.top, 6)
            }
            if interactive || onQuickPrompt != nil {
                diffReviewFooter
                    .padding(.top, 8)
            }
        }
        .sheet(isPresented: $showCommentSheet) {
            diffCommentSheet
        }
    }

    @ViewBuilder
    private func selectableRow(index: Int, sign: String, text: String, color: Color?) -> some View {
        let isSelected = selectionRange?.contains(index) == true
        let content = HStack(alignment: .top, spacing: 6) {
            Text(sign).foregroundStyle(color ?? palette.secondary)
            Text(text.isEmpty ? " " : text).foregroundStyle(color == nil ? palette.secondary : palette.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.caption.monospaced())
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(isSelected ? palette.link.opacity(0.18) : (color ?? .clear).opacity(0.12))
        .overlay(alignment: .leading) {
            if isSelected {
                Rectangle().fill(palette.link).frame(width: 2.5)
            }
        }

        if interactive {
            Button {
                MoshiHaptics.play(.selection)
                toggleSelection(at: index)
            } label: {
                content.contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        } else {
            content.textSelection(.enabled)
        }
    }

    private func toggleSelection(at index: Int) {
        guard let section = InlineDiffReviewHelper.fileSection(at: index, in: lines) else { return }
        if selectionRange == index...index {
            selectionAnchor = nil
            selectionRange = nil
        } else if let anchor = selectionAnchor, section.rows.contains(anchor) {
            selectionRange = min(anchor, index)...max(anchor, index)
        } else {
            selectionAnchor = index
            selectionRange = index...index
        }
    }

    @ViewBuilder
    private var diffReviewFooter: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let range = selectionRange, reviewSection != nil, onAttachReview != nil {
                HStack(spacing: 8) {
                    Text("已选 L\(range.lowerBound + 1)–L\(range.upperBound + 1)")
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(palette.link)
                    Spacer(minLength: 4)
                    Button("清除") {
                        selectionAnchor = nil
                        selectionRange = nil
                    }
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(palette.secondary)
                    .buttonStyle(.plain)

                    Button {
                        reviewComment = ""
                        showCommentSheet = true
                    } label: {
                        Label("提意见", systemImage: "text.bubble")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(palette.onAccent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(palette.accent, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            } else if interactive {
                Text("点选代码行可针对该段提意见")
                    .font(.caption2)
                    .foregroundStyle(palette.secondary)
            }

            if let onQuickPrompt, let section = reviewSection {
                let snippet = Array(lines[section.rows])
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        quickActionPill("解释改动", icon: "sparkles") {
                            onQuickPrompt(InlineDiffReviewHelper.quickActionPrompt(kind: .explain, filePath: section.path, diffLines: snippet, rowOffset: section.rows.lowerBound))
                        }
                        quickActionPill("补单测", icon: "checkmark.shield") {
                            onQuickPrompt(InlineDiffReviewHelper.quickActionPrompt(kind: .addTests, filePath: section.path, diffLines: snippet, rowOffset: section.rows.lowerBound))
                        }
                        quickActionPill("回滚此文件", icon: "arrow.uturn.backward") {
                            onQuickPrompt(InlineDiffReviewHelper.quickActionPrompt(kind: .revertFile, filePath: section.path, diffLines: snippet, rowOffset: section.rows.lowerBound))
                        }
                    }
                }
            }
        }
    }

    private func quickActionPill(_ title: String, icon: String, action: @escaping () -> Void) -> some View {
        Button {
            MoshiHaptics.play(.selection)
            action()
        } label: {
            Label(title, systemImage: icon)
                .font(.caption2.weight(.medium))
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(palette.fill, in: Capsule())
                .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
        }
        .buttonStyle(.plain)
    }

    private var diffCommentSheet: some View {
        let range = selectionRange ?? 0...0
        let filePath = reviewSection?.path ?? ""
        let fileName = (filePath as NSString).lastPathComponent
        return NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(fileName) · L\(range.lowerBound + 1)–L\(range.upperBound + 1)")
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(palette.secondary)
                    ScrollView {
                        VStack(alignment: .leading, spacing: 1) {
                            ForEach(Array(range), id: \.self) { idx in
                                if lines.indices.contains(idx) {
                                    let line = lines[idx]
                                    let prefix = line.kind == .added ? "+" : (line.kind == .removed ? "−" : " ")
                                    Text("\(prefix) \(line.text)")
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(line.kind == .added ? palette.ok : (line.kind == .removed ? palette.bad : palette.secondary))
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }
                        .padding(8)
                    }
                    .frame(maxHeight: 140)
                    .background(palette.codeBackground, in: RoundedRectangle(cornerRadius: 10))
                }

                TextField("写下对这段改动的修改意见或追问…", text: $reviewComment, axis: .vertical)
                    .lineLimit(3...8)
                    .padding(10)
                    .background(palette.card, in: RoundedRectangle(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.line, lineWidth: 0.75))

                Spacer()
            }
            .padding(16)
            .background(palette.background)
            .navigationTitle("行级代码审查")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { showCommentSheet = false }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("加入输入框") {
                        guard let range = selectionRange,
                              let annotation = InlineDiffReviewHelper.annotation(
                                  filePath: filePath,
                                  lines: lines,
                                  selectedRange: range,
                                  comment: reviewComment
                              ) else { return }
                        let prompt = DiffReviewPromptBuilder.buildPrompt(annotations: [annotation])
                        let chip = ComposerContextAttachment(
                            kind: .clipboardSnippet,
                            title: "审查 \(fileName):L\(annotation.startLine)-\(annotation.endLine)",
                            subtitle: annotation.comment,
                            content: prompt,
                            path: filePath
                        )
                        onAttachReview?(chip)
                        selectionAnchor = nil
                        selectionRange = nil
                        showCommentSheet = false
                    }
                    .disabled(reviewComment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .presentationDetents([.medium])
        .environment(\.moshiPalette, palette)
    }
}

#if DEBUG
/// Fixed Claude and Codex tool records for the isolated card UI test.
struct ToolCardsTestHost: View {
    @State private var interrupts = 0
    private let entries: [AgentTranscriptEntry] = ([
        ["id": "1", "kind": "tool", "name": "Bash", "text": #"{"command":"swift test --package-path Packages/MoshiCore"}"#],
        ["id": "2", "kind": "tool", "name": "shell", "text": #"{"command":["bash","-lc","git status --short"]}"#],
        ["id": "3", "kind": "tool", "name": "Edit", "text": #"{"file_path":"/repo/App.swift","old_string":"let retries = 1","new_string":"let retries = 3\nlet backoff = 2"}"#],
        ["id": "4", "kind": "tool", "name": "apply_patch", "text": "*** Begin Patch\n*** Update File: README.md\n@@\n 标题\n-旧说明\n+新说明\n*** End Patch"],
        ["id": "5", "kind": "tool", "name": "Read", "text": #"{"file_path":"/repo/Package.swift"}"#],
        ["id": "6", "kind": "tool", "name": "Bash", "text": #"{"command":"make lint"}"#, "failed": true]
    ] as [JSONValue]).map { value in
        var entry = AgentTranscriptEntry(value)
        entry.result = entry.failed ? "lint failed: 2 errors" : "ok"
        return entry
    }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(spacing: 0) { ForEach(entries) { ToolCallCard(entry: $0, running: false) } }
                    .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(.gray.opacity(0.3)))
                AgentWorkingRow { interrupts += 1 }
                Text("已发送 Esc \(interrupts) 次").font(.caption).accessibilityIdentifier("toolCards.interrupts")
                AgentWaitingBanner {}
            }.padding()
        }
    }
}
#endif
