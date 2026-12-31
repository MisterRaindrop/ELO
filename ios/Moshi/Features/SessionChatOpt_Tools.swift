import SwiftUI
import MoshiCore

struct DiffBlock: View {
    let lines: [AgentDiffLine]
    let truncated: Bool
    var defaultFilePath: String = ""
    var onAttachReview: ((ComposerContextAttachment) -> Void)? = nil
    var onQuickPrompt: ((String) -> Void)? = nil
    @Environment(\.moshiPalette) private var palette
    @Environment(\.chatRowWillResize) private var willResize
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
        willResize()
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
                        willResize()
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
                    .accessibilityIdentifier("chat.diff.reviewComment")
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
                        willResize()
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
/// Deterministic records for the process, file action and composer UI tests.
struct ToolCardsTestHost: View {
    @State private var interrupts = 0
    @State private var disclosures = ChatDisclosureStore()
    @State private var draft = ""
    @State private var action = ""
    private let process = ChatRowsEngine.projectTurnProcess(id: "process:fixture", items: [
        .thinking(.init(id: "thought", kind: "thinking", text: "Inspect the project before editing.")),
        .tool(.init(event: .init(id: "1", kind: "tool",
                                 text: #"{"command":"swift test --package-path Packages/MoshiCore"}"#, name: "Bash"),
                    approvalReceipt: .init(title: "Build", answer: "Approved"))),
        .tool(.init(event: .init(id: "2", kind: "tool", text: #"{"command":["bash","-lc","git status --short"]}"#, name: "exec"),
                    result: .init(id: "status", kind: "result", text: "ok"))),
        .tool(.init(event: .init(id: "3", kind: "tool",
                                 text: #"{"file_path":"/repo/App.swift","old_string":"let retries = 1","new_string":"let retries = 3\nlet backoff = 2"}"#,
                                 name: "Edit"))),
        .tool(.init(event: .init(id: "4", kind: "tool",
                                 text: "*** Begin Patch\n*** Update File: README.md\n@@\n 标题\n-旧说明\n+新说明\n*** End Patch",
                                 name: "apply_patch"))),
        .tool(.init(event: .init(id: "5", kind: "tool", text: #"{"file_path":"/repo/Package.swift"}"#, name: "Read"))),
        .tool(.init(event: .init(id: "6", kind: "tool", text: #"{"command":"make lint"}"#, name: "Bash"),
                    result: .init(id: "lint", kind: "result", text: "lint failed: 2 errors", failed: true)))
    ])

    var body: some View {
        VStack(spacing: 8) {
            ChatFeedCollectionView(
                items: [.init(id: process.id, contentSignature: process.hashValue),
                        .init(id: "waiting", contentSignature: 1)],
                dark: false, spacing: 10, horizontalInset: 14, verticalInset: 12,
                leadingMargin: 0, trailingMargin: 0, startAtBottom: false,
                accessibilityID: "toolCards.feed", scrollCommand: nil,
                onVisibleIDsChanged: nil, onAtBottomChanged: nil, onUserScrollingChanged: nil,
                followsBottom: { false }, onTapBackground: nil, onOpenURL: nil, onOpenFile: nil,
                onCopyText: nil, onSpeakText: nil
            ) { id in
                if id == process.id {
                    ChatProcessRowView(row: process, disclosures: disclosures, cwd: "/repo",
                                       onOpenFile: { action = $0.absolutePath },
                                       onAttachReview: { action = $0.title }, onQuickPrompt: { draft = $0 })
                } else {
                    ChatInteractionDockView(interaction: SessionInteraction.handoff(agent: "codex"),
                                            onSubmit: { _ in }, onOpenTerminal: {})
                }
            }
            Text(action).font(.caption).accessibilityIdentifier("toolCards.action")
            Text("已发送 Esc \(interrupts) 次").font(.caption).accessibilityIdentifier("toolCards.interrupts")
            MinimalCapsuleComposer(
                text: $draft, placeholder: "继续发消息…", context: .work, models: [],
                selectedModelID: .constant(""), effort: .constant(.auto), isWorking: true,
                stopAccessibilityID: "sessionChat.interrupt",
                onStop: { interrupts += 1 }, onSend: { draft = "" }
            ).padding(.horizontal, 16)
        }
    }
}
#endif
