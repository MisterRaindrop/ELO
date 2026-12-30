import SwiftUI
import MoshiCore

struct GitDiffView: View {
    let hostID: String
    let repository: String
    let file: JSONValue
    var scope: String? = nil
    var revision: String? = nil
    @Environment(WorkspaceStore.self) private var store
    @State private var source: String?
    @State private var diff: GitDiff?
    @State private var truncated = false
    @State private var combined = false
    @State private var error: String?
    @State private var retry = 0
    @State private var annotatingLine: GitDiff.Line?
    @State private var annotationComment = ""
    @State private var sendingReview = false
    @State private var reviewNotice: String?

    private var reviewBridge: DiffReviewBridge { DiffReviewBridge.shared }

    var body: some View {
        Group {
            if let diff {
                VStack(spacing: 0) {
                    if combined {
                        Label("当前 Mac 返回工作区合并差异", systemImage: "info.circle").font(.caption).padding(8)
                    }
                    if let reviewNotice {
                        Label(reviewNotice, systemImage: "checkmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.green)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                    }
                    if diff.files.isEmpty { ContentUnavailableView("暂无差异", systemImage: "doc.text") }
                    else {
                        GitDiffContent(diff: diff, truncated: truncated, filePath: file.gitPath) { tapped in
                            annotatingLine = tapped
                            annotationComment = ""
                        }
                    }
                    if !reviewBridge.annotations.isEmpty {
                        HStack(spacing: 10) {
                            Label("待发批注 \(reviewBridge.annotations.count) 条", systemImage: "text.bubble")
                                .font(.caption.weight(.semibold))
                            Spacer()
                            Button("清空") { reviewBridge.clear() }
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Button {
                                Task { await sendReviewToAgent() }
                            } label: {
                                Text(sendingReview ? "发送中…" : "发给 Agent 修改")
                                    .font(.caption.weight(.semibold))
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .foregroundStyle(.white)
                                    .background(Color.accentColor, in: Capsule())
                            }
                            .buttonStyle(.plain)
                            .disabled(sendingReview)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(.bar)
                    }
                }
            } else if let error {
                ContentUnavailableView {
                    Label("无法读取差异", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(error)
                } actions: {
                    Button("重试") { retry += 1 }.buttonStyle(.bordered)
                }
            } else { ProgressView() }
        }
        .navigationTitle((file.gitPath as NSString).lastPathComponent).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let diff, let source {
                ToolbarItem(placement: .principal) {
                    let maxWidth = SessionTitleView.maxTitleWidth(containerWidth: HoldToTalkButton.screenSize.width, trailingButtonCount: 1)
                    VStack(spacing: 1) {
                        Text((file.gitPath as NSString).lastPathComponent)
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)
                            .truncationMode(.tail)
                        GitChangeCounts(additions: diff.additions, deletions: diff.deletions)
                    }
                    .frame(minWidth: 0, maxWidth: maxWidth)
                    .clipped()
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu("差异操作", systemImage: "ellipsis.circle") {
                        Button("复制差异", systemImage: "doc.on.doc") { UIPasteboard.general.string = source }
                        ShareLink(item: source) { Label("分享差异", systemImage: "square.and.arrow.up") }
                    }
                }
            }
        }
        .task(id: retry) {
            error = nil
            do {
                var input: [String: JSONValue] = ["hostId": .string(hostID), "repositoryPath": .string(repository), "path": file["path"]]
                if let scope { input["scope"] = .string(scope) }
                if let revision { input["revision"] = .string(revision) }
                if let original = file["originalPath"].string { input["originalPath"] = .string(original) }
                let result = try await store.command("remote-git-diff:read", input: .object(input))
                guard let content = result["content"].string else { throw MacError.invalidResponse }
                let parsed = await Task.detached(priority: .userInitiated) { GitDiffParser.parse(content) }.value
                guard !Task.isCancelled else { return }
                source = content
                truncated = result["truncated"].bool
                combined = scope != nil && result["scope"].string != scope
                diff = parsed
            } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
        }
        .sheet(isPresented: Binding(get: { annotatingLine != nil }, set: { if !$0 { annotatingLine = nil } })) {
            if let line = annotatingLine {
                NavigationStack {
                    Form {
                        Section("选中代码行") {
                            Text(line.text)
                                .font(.caption.monospaced())
                                .lineLimit(4)
                        }
                        Section("批注意见") {
                            TextField("写给 Agent 的修改建议…", text: $annotationComment, axis: .vertical)
                                .lineLimit(2...6)
                        }
                    }
                    .navigationTitle("添加行级批注")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("取消") { annotatingLine = nil } }
                        ToolbarItem(placement: .confirmationAction) {
                            Button("加入批注") {
                                let num = line.newNumber ?? line.oldNumber ?? 1
                                reviewBridge.addAnnotation(
                                    filePath: file.gitPath,
                                    startLine: num,
                                    endLine: num,
                                    snippetLines: [line.text],
                                    comment: annotationComment
                                )
                                Haptics.select()
                                annotatingLine = nil
                            }
                            .disabled(annotationComment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            .fontWeight(.semibold)
                        }
                    }
                }
                .presentationDetents([.medium])
            }
        }
    }

    private func sendReviewToAgent() async {
        guard !sendingReview else { return }
        sendingReview = true
        defer { sendingReview = false }
        do {
            let prompt = try await reviewBridge.sendToActiveSession(store: store)
            if reviewBridge.fallbackDraft != nil {
                UIPasteboard.general.string = prompt
                reviewNotice = "未绑定活跃会话，批注提示词已复制到剪贴板"
            } else {
                reviewNotice = "已将批注发送给当前 Agent 会话"
            }
            Haptics.success()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

struct GitDiffContent: View {
    private let diff: GitDiff
    private let truncated: Bool
    private let onTapLine: ((GitDiff.Line) -> Void)?

    init(diff: GitDiff, truncated: Bool = false, filePath _: String? = nil, onTapLine: ((GitDiff.Line) -> Void)? = nil) {
        self.diff = diff
        self.truncated = truncated
        self.onTapLine = onTapLine
    }

    var body: some View {
        GeometryReader { viewport in
            ScrollView([.horizontal, .vertical]) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if truncated { Text("差异过长，当前只显示部分内容。").foregroundStyle(.secondary).padding(8) }
                    // Indices are stable within an immutable patch, even for
                    // identical lines. Do not materialize a second flat row array.
                    ForEach(diff.files.indices, id: \.self) { index in
                        let file = diff.files[index]
                        ForEach(file.headers.indices, id: \.self) { header in
                            Text(file.headers[header]).foregroundStyle(.secondary).fixedSize(horizontal: true, vertical: false)
                                .padding(.horizontal, 8)
                        }
                        ForEach(file.hunks.indices, id: \.self) { hunkIndex in
                            let hunk = file.hunks[hunkIndex]
                            Text(hunk.header).foregroundStyle(.blue).padding(6)
                                .frame(minWidth: viewport.size.width, alignment: .leading).background(.blue.opacity(0.12))
                            ForEach(hunk.lines.indices, id: \.self) { lineIndex in
                                changeRow(hunk.lines[lineIndex], width: viewport.size.width)
                            }
                        }
                    }
                }
                .font(.system(.caption, design: .monospaced))
                .frame(minWidth: viewport.size.width, alignment: .leading)
                .textSelection(.enabled)
            }.defaultScrollAnchor(.topLeading)
        }
    }

    @ViewBuilder private func changeRow(_ change: GitDiff.Line, width: CGFloat) -> some View {
        if let onTapLine, change.kind != .annotation {
            Button { onTapLine(change) } label: { line(change, width: width) }
                .buttonStyle(.plain)
        } else {
            line(change, width: width)
        }
    }

    private func line(_ line: GitDiff.Line, width: CGFloat) -> some View {
        let tint: Color = line.kind == .addition ? .green : line.kind == .deletion ? .red : .clear
        return HStack(spacing: 8) {
            Text(line.oldNumber.map(String.init) ?? "").frame(width: 45, alignment: .trailing).foregroundStyle(.secondary)
            Text(line.newNumber.map(String.init) ?? "").frame(width: 45, alignment: .trailing).foregroundStyle(.secondary)
            Text(line.text).foregroundStyle(line.kind == .annotation ? .secondary : .primary)
                .fixedSize(horizontal: true, vertical: false).accessibilityIdentifier("gitDiffLine")
        }
        .padding(.horizontal, 6).padding(.vertical, 2)
        .frame(minWidth: width, alignment: .leading).background(tint.opacity(0.13))
    }
}
