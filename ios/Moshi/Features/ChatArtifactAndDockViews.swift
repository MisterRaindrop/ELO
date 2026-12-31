import MoshiCore
import SwiftUI

/// Shares one viewer between approval previews, review artifacts and the
/// latest turn. Statistics always use the original, unabridged patch.
struct ChatDiffCodeView: View {
    let patch: String
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    static func patch(for diff: ChatApprovalDiffModel) -> String? {
        if let patch = diff.unifiedDiff, !patch.isEmpty { return patch }
        guard diff.oldText != nil || diff.newText != nil else { return nil }
        func marked(_ text: String?, _ marker: String) -> [String] {
            guard let text, !text.isEmpty else { return [] }
            var lines = text.components(separatedBy: "\n")
            if lines.last == "" { lines.removeLast() }
            return lines.map { marker + $0 }
        }
        return (marked(diff.oldText, "-") + marked(diff.newText, "+")).joined(separator: "\n")
    }

    private func line(_ line: Substring) -> some View {
        let header = line.hasPrefix("+++ ") || line.hasPrefix("--- ") || line.hasPrefix("diff --git ") || line.hasPrefix("@@")
        let tint = header ? palette.secondary : line.first == "+" ? ChatAccent.green
            : line.first == "-" ? ChatAccent.red : palette.ink
        return Text(verbatim: line.isEmpty ? " " : String(line))
            .font(.caption.monospaced()).foregroundStyle(tint)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 10).padding(.vertical, 2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tint.opacity(tint == palette.ink ? 0 : 0.09))
    }

    var body: some View {
        let lines = patch.split(separator: "\n", maxSplits: 2_000, omittingEmptySubsequences: false)
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(0..<min(lines.count, 2_000), id: \.self) { line(lines[$0]) }
            if lines.count > 2_000 {
                ChatDockAlert(text: lang.t("Preview truncated", zh: "预览已截断"), caution: true).padding(8)
            }
        }
        .textSelection(.enabled)
        .padding(.vertical, 6)
        .background(palette.ink.opacity(0.045), in: .rect(cornerRadius: 10))
        .clipShape(.rect(cornerRadius: 10))
    }
}

struct ChatArtifactFilePill: View {
    let artifact: ChatArtifactModel
    var onOpenFile: ((String) -> Void)?

    var body: some View {
        let path = artifact.path ?? artifact.fileName
        let file = artifact.fileName ?? path?.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? artifact.title
        if let path, !path.isEmpty, let onOpenFile {
            Button { onOpenFile(path) } label: {
                ChatDockTag(text: file).frame(minHeight: 32).contentShape(Rectangle())
            }
            .buttonStyle(.plain).accessibilityHint(path).accessibilityIdentifier("chat.artifact.file.\(artifact.id)")
        } else { ChatDockTag(text: file) }
    }
}

struct ChatArtifactPreview: View {
    let artifact: ChatArtifactModel
    var initiallyOpen = false
    var onOpenFile: ((String) -> Void)?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.chatRowWillResize) private var willResize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var open: Bool?

    @ViewBuilder private func preview(_ content: String) -> some View {
        switch artifact.kind {
        case "markdown":
            ChatMarkdownView(source: content, onOpenFile: onOpenFile)
        case "diff":
            ChatDiffCodeView(patch: content)
        case "html":
            // The remote file reader has a non-persistent data store, no
            // scripts and a data-only CSP. Artifacts never navigate out.
            RemoteHTMLPreview(content: content, path: "")
                .environment(\.openURL, OpenURLAction { _ in .discarded })
                .frame(height: 340).clipShape(.rect(cornerRadius: 12))
        default:
            Text(verbatim: content).font(.caption.monospaced()).lineSpacing(4)
                .textSelection(.enabled).padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(palette.fill, in: .rect(cornerRadius: 10))
        }
    }

    var body: some View {
        let expanded = open ?? initiallyOpen
        if let content = artifact.inlineContent, !content.isEmpty {
            Button {
                willResize()
                open = !expanded
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "chevron.right").font(.caption2)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: expanded)
                    Text(lang.t("Preview", zh: "预览")).font(.caption.weight(.medium))
                }
                .foregroundStyle(palette.secondary).frame(minHeight: 32).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityIdentifier("chat.artifact.preview.\(artifact.id)")
            if expanded {
                ChatCappedScroll(limit: 340) { preview(content) }
            }
        }
        if artifact.truncated == true {
            ChatDockAlert(text: lang.t("Preview truncated", zh: "预览已截断"), caution: true)
        }
    }
}

@Observable @MainActor final class ChatArtifactSubmissions {
    enum Status { case sending, done, failed }
    private struct Entry {
        let revision: String
        let status: Status
    }
    private var entries: [String: Entry] = [:]

    func status(for artifact: ChatArtifactModel) -> Status? {
        guard let entry = entries[artifact.id], entry.revision == artifact.revision else { return nil }
        return entry.status
    }

    func proceed(_ artifact: ChatArtifactModel, send: (ChatArtifactModel) async throws -> Void) async {
        guard artifact.requestFeedback == true, artifact.reviewState != "superseded", artifact.reviewState != "approved",
              status(for: artifact) != .done, status(for: artifact) != .sending else { return }
        entries[artifact.id] = .init(revision: artifact.revision, status: .sending)
        let result: Status
        do {
            try await send(artifact)
            result = .done
        } catch {
            result = .failed
        }
        guard status(for: artifact) == .sending else { return }
        entries[artifact.id] = .init(revision: artifact.revision, status: result)
    }
}

struct ChatArtifactCardView: View {
    let artifact: ChatArtifactModel
    var canProceed = false
    var busy = false
    var submissions: ChatArtifactSubmissions?
    var onOpenFile: ((String) -> Void)?
    var onProceed: ((ChatArtifactModel) async throws -> Void)?
    @State private var local = ChatArtifactSubmissions()
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    static func proceedMessage(_ artifact: ChatArtifactModel, zh: Bool) -> String {
        zh ? "请继续执行方案「\(artifact.title)」。" : "Please proceed with \"\(artifact.title)\"."
    }

    var body: some View {
        let store = submissions ?? local
        let status = store.status(for: artifact)
        let sending = status == .sending
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Image(systemName: ["html", "code"].contains(artifact.kind) ? "chevron.left.forwardslash.chevron.right" : "doc.text")
                    .foregroundStyle(palette.secondary)
                Text(artifact.title).font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity, alignment: .leading)
                if artifact.fileName != nil || artifact.path != nil {
                    ChatArtifactFilePill(artifact: artifact, onOpenFile: onOpenFile)
                }
            }
            if let summary = artifact.summary, !summary.isEmpty {
                Text(summary).foregroundStyle(palette.secondary).textSelection(.enabled)
            }
            ChatArtifactPreview(artifact: artifact, initiallyOpen: artifact.kind == "html", onOpenFile: onOpenFile)
                .id(artifact.revision)
            if artifact.reviewState == "approved" || status == .done {
                Label(lang.t("Proceeded", zh: "已继续"), systemImage: "checkmark")
                    .font(.footnote.weight(.medium)).foregroundStyle(ChatAccent.green)
                    .padding(.horizontal, 14).padding(.vertical, 7)
                    .background(ChatAccent.green.opacity(0.12), in: Capsule()).frame(minHeight: 40)
                    .accessibilityIdentifier("chat.artifact.done")
            } else if sending || (artifact.requestFeedback == true && artifact.reviewState != "superseded" && canProceed) {
                HStack {
                    Button(sending ? lang.t("Submitting…", zh: "提交中…") : lang.t("Proceed", zh: "继续")) {
                        guard let onProceed else { return }
                        Task { await store.proceed(artifact, send: onProceed) }
                    }
                    .buttonStyle(ChatPillStyle(primary: true)).disabled(onProceed == nil || busy || sending)
                    .accessibilityIdentifier("chat.artifact.proceed.\(artifact.id)")
                    if status == .failed {
                        ChatDockAlert(text: lang.t("Couldn’t proceed. Try again.", zh: "提交失败，请重试"))
                    }
                }
            }
        }
        .font(.footnote).foregroundStyle(palette.ink).padding(16)
        .modifier(ChatCardSurface(radius: 16)).padding(.vertical, 4)
        .accessibilityElement(children: .contain).accessibilityIdentifier("chat.artifact.\(artifact.id)")
    }
}

struct ChatPlanDockView: View {
    let plan: [ChatPlanStepModel]
    var compact = false
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var manual: Bool?

    static func summary(_ steps: [ChatPlanStepModel]) -> (done: Int, active: String?) {
        (steps.count { $0.status == "completed" }, steps.first { $0.status == "in_progress" }?.title)
    }

    static func symbol(_ status: String) -> String {
        switch status {
        case "completed": "✓"
        case "in_progress": "◉"
        case "failed": "✕"
        case "skipped": "–"
        default: "○"
        }
    }

    private func color(_ status: String) -> Color {
        switch status {
        case "completed": ChatAccent.green
        case "in_progress": ChatAccent.blue
        case "failed": ChatAccent.red
        default: palette.secondary
        }
    }

    var body: some View {
        if !plan.isEmpty {
            let expanded = manual ?? !compact
            let summary = Self.summary(plan)
            VStack(alignment: .leading, spacing: 0) {
                Button { manual = !expanded } label: {
                    HStack(spacing: 7) {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption2)
                        Text(lang.t("Plan \(summary.done)/\(plan.count)", zh: "计划进度 \(summary.done)/\(plan.count)"))
                            .fontWeight(.semibold).monospacedDigit().layoutPriority(1)
                        if !expanded, let active = summary.active { Text(active).foregroundStyle(palette.secondary).lineLimit(1) }
                    }
                    .frame(maxWidth: .infinity, minHeight: compact ? 34 : 40, alignment: .leading)
                    .contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityIdentifier("chat.plan.toggle")
                if expanded {
                    ChatCappedScroll(limit: 118) {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(plan.indices, id: \.self) { index in
                                let step = plan[index]
                                HStack(alignment: .firstTextBaseline) {
                                    Text(Self.symbol(step.status)).foregroundStyle(color(step.status)).frame(width: 14)
                                    Text(step.title).strikethrough(step.status == "completed")
                                        .foregroundStyle(step.status == "completed" ? palette.secondary : palette.ink)
                                }
                            }
                        }.padding(.bottom, 10)
                    }
                }
            }
            .font(.footnote).foregroundStyle(palette.ink).padding(.horizontal, 12)
            .modifier(ChatCardSurface(radius: 12))
            .onChange(of: compact) { manual = nil }
        }
    }
}

struct ChatTurnDiffPanelView: View, Equatable {
    let turnDiff: ChatTurnDiffModel?
    var compact = false
    @State private var expandedTurn: String?
    @Environment(\.eloLanguage) private var lang
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.turnDiff == rhs.turnDiff && lhs.compact == rhs.compact
    }

    var body: some View {
        if let turnDiff, let stats = ChatTurnDiffSummary.summarize(patch: turnDiff.unifiedDiff) {
            let expanded = expandedTurn == turnDiff.turnId
            VStack(spacing: 0) {
                Button { expandedTurn = expanded ? nil : turnDiff.turnId } label: {
                    HStack(spacing: 7) {
                        Image(systemName: "plusminus")
                        Text(lang.t("Turn changes", zh: "本轮变更")).fontWeight(.semibold)
                        Text(lang.t(stats.files == 1 ? "1 file" : "\(stats.files) files", zh: "\(stats.files) 个文件"))
                            .foregroundStyle(palette.secondary).lineLimit(1)
                        Spacer(minLength: 0)
                        Text("+\(stats.added)").foregroundStyle(ChatAccent.green).font(.caption.monospaced())
                        Text("-\(stats.removed)").foregroundStyle(ChatAccent.red).font(.caption.monospaced())
                        Image(systemName: "chevron.down").font(.caption2)
                            .rotationEffect(.degrees(expanded ? 180 : 0))
                            .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: expanded)
                    }
                    .padding(.horizontal, 12).frame(minHeight: compact ? 34 : 40).contentShape(Rectangle())
                }
                .buttonStyle(.plain).accessibilityIdentifier("chat.turnDiff.toggle")
                if expanded {
                    if turnDiff.partial == true {
                        Text(lang.t("Partial diff", zh: "仅显示部分变更")).font(.caption).foregroundStyle(palette.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.bottom, 4)
                    }
                    ChatCappedScroll(limit: 220) { ChatDiffCodeView(patch: turnDiff.unifiedDiff) }
                }
            }
            .font(.footnote).foregroundStyle(palette.ink).modifier(ChatCardSurface(radius: 12))
            .onChange(of: compact) { if compact { expandedTurn = nil } }
        }
    }
}

struct ChatQueueBarView: View {
    struct Item: Identifiable {
        let id: String
        let text: String
        var attachmentCount = 0
        var steer = false
        var failure: String?
        var locked = false
        var canRetry = false
        var delivering = false

        init(id: String, text: String, attachmentCount: Int = 0) {
            self.id = id
            self.text = text
            self.attachmentCount = attachmentCount
        }

        init(_ message: ChatQueuedMessageModel) {
            self.init(id: message.id, text: message.text, attachmentCount: message.attachmentCount ?? message.imageCount)
        }
    }

    let items: [Item]
    var paused = false
    var pauseReason: String?
    var onResume: (() -> Void)?
    var onSendAll: (() -> Void)?
    var onMove: ((String, Int) -> Void)?
    var onSteer: ((String) -> Void)?
    var onEdit: ((String) -> Void)?
    var onRetry: ((String) -> Void)?
    var onRemove: ((String) -> Void)?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    private var heading: some View {
        HStack(spacing: 7) {
            Text(lang.t("Queued (\(items.count))", zh: "排队中 (\(items.count))"))
                .fontWeight(.semibold).monospacedDigit().accessibilityIdentifier("chat.queue.heading")
            if paused {
                Text(pauseReason ?? lang.t("Queue paused", zh: "队列已暂停"))
                    .font(.caption2.weight(.medium)).lineLimit(2).foregroundStyle(ChatAccent.amber)
                    .padding(.horizontal, 6).padding(.vertical, 2).background(ChatAccent.amber.opacity(0.12), in: Capsule())
            }
        }
    }

    private var controls: some View {
        HStack(spacing: 10) {
            if paused, let onResume {
                Button(lang.t("Resume queue", zh: "恢复队列"), action: onResume).accessibilityIdentifier("chat.queue.resume")
            }
            if let onSendAll {
                Button(lang.t("Send all", zh: "合并全部发送"), action: onSendAll).accessibilityIdentifier("chat.queue.merge")
            }
        }.foregroundStyle(ChatAccent.blue).fontWeight(.medium).buttonStyle(.plain)
    }

    private func menu(_ item: Item, index: Int) -> some View {
        Menu {
            if !item.locked, let onMove {
                Button(lang.t("Move up", zh: "上移"), systemImage: "arrow.up") { onMove(item.id, -1) }
                    .disabled(index == 0 || items[index - 1].locked)
                Button(lang.t("Move down", zh: "下移"), systemImage: "arrow.down") { onMove(item.id, 1) }
                    .disabled(index + 1 >= items.count || items[index + 1].locked)
            }
            if !item.locked, let onSteer {
                Button(lang.t("Steer now", zh: "立即插队"), systemImage: "arrow.up.to.line") { onSteer(item.id) }
            }
            if let onEdit {
                Button(lang.t("Edit in draft", zh: "编辑回草稿"), systemImage: "pencil") { onEdit(item.id) }
            }
            if item.canRetry, let onRetry {
                Button(lang.t("Retry", zh: "重试"), systemImage: "arrow.clockwise") { onRetry(item.id) }
            }
            if let onRemove {
                Button(lang.t("Delete", zh: "删除"), systemImage: "trash", role: .destructive) { onRemove(item.id) }
            }
        } label: {
            Image(systemName: "ellipsis").frame(width: 36, height: 36).contentShape(Rectangle())
        }
        .accessibilityLabel(lang.t("Queued message actions", zh: "排队消息操作"))
        .accessibilityIdentifier("sessionChat.queued.menu")
    }

    private func row(_ item: Item, index: Int) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Text("\(index + 1)").font(.caption.monospacedDigit()).foregroundStyle(palette.secondary)
                .frame(minWidth: 20, minHeight: 20).background(palette.fill, in: .rect(cornerRadius: 6))
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 5) {
                    if item.steer { ChatDockTag(text: lang.t("Steer", zh: "插队")) }
                    Text(item.text).lineLimit(2)
                    if item.attachmentCount > 0 { Label("\(item.attachmentCount)", systemImage: "paperclip").font(.caption) }
                }
                if let failure = item.failure { Text(failure).font(.caption).foregroundStyle(ChatAccent.red).lineLimit(3) }
            }.frame(maxWidth: .infinity, alignment: .leading)
            if item.delivering {
                ProgressView().frame(width: 36, height: 36).accessibilityLabel(lang.t("Sending", zh: "正在发送"))
            } else if onMove != nil || onEdit != nil || onRetry != nil || onRemove != nil || onSteer != nil {
                menu(item, index: index)
            }
        }
        .accessibilityElement(children: .contain).accessibilityIdentifier("sessionChat.queued")
    }

    var body: some View {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                ViewThatFits(in: .horizontal) {
                    HStack { heading.fixedSize(); Spacer(minLength: 6); controls.fixedSize() }
                    VStack(alignment: .leading) { heading; controls }
                }.frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                ChatCappedScroll(limit: 124) {
                    VStack(spacing: 2) {
                        ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                            row(item, index: index)
                        }
                    }
                }
            }
            .font(.footnote).foregroundStyle(palette.ink)
            .padding(.horizontal, 12).padding(.vertical, 5).modifier(ChatCardSurface(radius: 14))
        }
    }
}
