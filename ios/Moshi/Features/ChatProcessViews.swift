import MoshiCore
import SwiftUI

/// Owned by a conversation, independently of the lifetime of any hosting cell.
/// As on desktop, a write (including closing a row) refreshes its recency.
@Observable @MainActor final class ChatDisclosureStore {
    private(set) var entries: [String: Bool] = [:]
    @ObservationIgnored private var order: [String] = []
    private static let capacity = 500

    subscript(_ key: String) -> Bool { entries[key] == true }

    func set(_ key: String, open: Bool) {
        if entries[key] != nil { order.removeAll { $0 == key } }
        order.append(key)
        entries[key] = open
        if order.count > Self.capacity { entries.removeValue(forKey: order.removeFirst()) }
    }

    /// Loading history can reveal the user message before a partial process.
    /// The process and gaps gain a new anchor, while tool and thought IDs stay put.
    func moveProcess(from old: String, to new: String) {
        guard old != new else { return }
        let keys = order.filter { $0 == old || $0 == old + ":earlier" || $0.hasPrefix(old + ":gap:") }
        for key in keys {
            guard let open = entries.removeValue(forKey: key) else { continue }
            order.removeAll { $0 == key }
            set(new + key.dropFirst(old.count), open: open)
        }
    }
}

/// The live clock is confined to this label. Time spent waiting for approval
/// must neither tick on screen nor count towards the next work interval.
struct ChatElapsedClockView: View {
    let row: ChatProcessRow
    var visible = true
    @Environment(\.moshiPalette) private var palette

    // A streaming answer can close the segment before the provider sends
    // its end time. Keep just the clock fields, never the tool payloads.
    struct Timing: Equatable {
        let id: String
        var start: Double?
        var end: Double?
        var waited: Double
        let running: Bool
        let waiting: Bool

        init(_ row: ChatProcessRow) {
            id = row.id
            start = row.startedAt
            end = row.waiting ? row.waitingSince : row.endedAt
            waited = row.waitedMs ?? 0
            running = row.running
            waiting = row.waiting
        }

        func retaining(_ prior: Timing?, now: Double) -> Timing {
            var clock = self
            if waiting && end == nil {
                clock.end = prior?.id == id && prior?.waiting == true ? prior?.end ?? now : now
            } else if !running && !waiting, let prior, prior.id == id {
                clock.start = prior.start ?? start
                clock.waited = prior.waited
                clock.end = prior.waiting ? prior.end : end ?? prior.end ?? (prior.running ? now : nil)
            }
            return clock
        }

        func seconds(now: Double) -> Int? {
            guard let start, let finish = end ?? (running || waiting ? now : nil) else { return nil }
            let seconds = floor((finish - start - waited) / 1_000)
            return seconds >= 0 ? Int(exactly: seconds) : nil
        }
    }

    @State private var retained: Timing?

    var body: some View {
        let timing = Timing(row)
        let clock = timing.retaining(retained, now: Date.now.timeIntervalSince1970 * 1_000)
        Group {
            if clock.start != nil {
                if visible && clock.running && !clock.waiting {
                    TimelineView(.periodic(from: .now, by: 1)) { tick in label(clock, at: tick.date) }
                } else {
                    label(clock, at: .now)
                }
            }
        }
        .onChange(of: timing, initial: true) { retained = clock }
    }

    @ViewBuilder private func label(_ clock: Timing, at date: Date) -> some View {
        if let seconds = clock.seconds(now: date.timeIntervalSince1970 * 1_000) {
            Text(ChatRowsEngine.formatElapsedSeconds(seconds))
                .font(.caption.monospacedDigit()).foregroundStyle(palette.faint)
                .fixedSize().accessibilityIdentifier("chat.process.clock")
        }
    }
}

private struct ChatProcessLabel: View {
    let text: String
    let running: Bool
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let label = Text(text).lineLimit(1)
        if running && !reduceMotion {
            label.phaseAnimator([false, true]) { content, swept in
                content.foregroundStyle(
                    LinearGradient(colors: [palette.secondary, palette.ink, palette.secondary],
                                   startPoint: .init(x: swept ? 1 : -1, y: 0.35),
                                   endPoint: .init(x: swept ? 2 : 0, y: 0.65))
                )
            } animation: { swept in
                swept ? .easeInOut(duration: 2.6) : nil
            }
        } else {
            label.foregroundStyle(palette.secondary)
        }
    }
}

private struct ChatDisclosureChevron: View {
    let expanded: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        Image(systemName: "chevron.right")
            .font(.system(size: 11, weight: .medium))
            .frame(width: 11)
            .rotationEffect(.degrees(expanded ? 90 : 0))
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.14), value: expanded)
            .accessibilityHidden(true)
    }
}

private extension View {
    /// Give the button its own intrinsic height and accessibility shape even
    /// when a hosting cell is fitting an expanded sibling.
    func disclosureHeader() -> some View {
        buttonStyle(.plain)
            .fixedSize(horizontal: false, vertical: true)
            .contentShape(.accessibility, Rectangle())
            .accessibilityElement(children: .combine)
    }
}

struct ChatProcessRowView: View {
    let row: ChatProcessRow
    let disclosures: ChatDisclosureStore
    var cwd: String?
    var visible = true
    var onOpenFile: ((ChatToolFileTarget) -> Void)?
    var onAttachReview: ((ComposerContextAttachment) -> Void)?
    var onQuickPrompt: ((String) -> Void)?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.chatRowWillResize) private var willResize

    private var settled: Bool { !row.running && !row.waiting }
    private var expanded: Bool { !row.placeholder && disclosures[row.id] }
    private var pageKey: String { row.id + ":earlier" }

    static func collapsedDetail(_ row: ChatProcessRow, zh: Bool, cwd: String?) -> String {
        if row.toolCount == 1 {
            for case .tool(let call) in row.items {
                let text = ChatRowsEngine.toolSummary(name: call.event.name, input: call.event.text, zh: zh, cwd: cwd).target
                if !text.isEmpty { return text.count > 48 ? String(text.prefix(47)) + "…" : text }
            }
        }
        return ChatRowsEngine.processSteps(row.toolCount, zh: zh)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if row.placeholder {
                header
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("chat.process.placeholder")
            } else {
                Button {
                    willResize()
                    disclosures.set(row.id, open: !expanded)
                } label: { header }
                .disclosureHeader()
                .accessibilityValue(expanded ? lang.t("Expanded", zh: "已展开") : lang.t("Collapsed", zh: "已折叠"))
                .accessibilityIdentifier("chat.process.\(row.id)")

                if expanded { items }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
    }

    private var header: some View {
        HStack(spacing: 6) {
            ChatProcessLabel(text: ChatRowsEngine.summarizeProcessRow(row, zh: lang.isChinese, labelOnly: true),
                             running: visible && row.running)
                .layoutPriority(2)
            ChatElapsedClockView(row: row, visible: visible)
            if !row.placeholder {
                if settled && !expanded && row.toolCount > 0 {
                    Text("· " + Self.collapsedDetail(row, zh: lang.isChinese, cwd: cwd))
                        .font(row.toolCount == 1 ? .caption.monospaced() : .caption)
                        .foregroundStyle(palette.faint)
                        .truncationMode(.tail)
                }
                if row.failedCount > 0 {
                    let count = row.failedCount
                    if settled && !row.interrupted && !row.lastToolFailed {
                        Text(lang.t("· \(count) recovered", zh: "· \(count) 步已恢复"))
                            .font(.caption.monospacedDigit()).foregroundStyle(palette.faint).layoutPriority(1)
                    } else {
                        Text(lang.t("\(count) failed", zh: "\(count) 步失败"))
                            .font(.caption.monospacedDigit()).foregroundStyle(palette.bad).layoutPriority(1)
                    }
                }
                ChatDisclosureChevron(expanded: expanded)
            }
        }
        .font(.footnote)
        .lineLimit(1)
        .foregroundStyle(palette.secondary)
        .frame(maxWidth: .infinity, minHeight: 26, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var items: some View {
        let segments = ChatRowsEngine.buildProcessSegments(
            items: row.items, showAll: disclosures[pageKey],
            isExpanded: { disclosures[row.id + ":" + $0] }
        )
        let gaps = segments.count { if case .collapsed = $0 { true } else { false } }
        return VStack(alignment: .leading, spacing: 4) {
            ForEach(segments, id: \.disclosureID) { segment in
                switch segment {
                case .collapsed(let gap):
                    Button {
                        willResize()
                        let key = gaps == 1 && gap.position == .leading ? pageKey : row.id + ":" + gap.key
                        disclosures.set(key, open: true)
                    } label: {
                        HStack(spacing: 6) {
                            Text(ChatRowsEngine.formatCollapsedProcessSegment(gap, zh: lang.isChinese))
                            if gap.failedCount > 0 {
                                Text(lang.t("\(gap.failedCount) failed", zh: "含 \(gap.failedCount) 步失败"))
                                    .font(.caption2.weight(.medium)).foregroundStyle(palette.bad)
                                    .padding(.horizontal, 6).padding(.vertical, 1)
                                    .background(palette.bad.opacity(0.12), in: Capsule())
                            }
                        }
                        .font(.caption).foregroundStyle(palette.secondary)
                        .frame(maxWidth: .infinity, minHeight: 26, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .disclosureHeader()
                    .accessibilityIdentifier("chat.gap.\(gap.key)")
                case .item(.thinking(let event), _):
                    ChatThinkingLineView(event: event, disclosures: disclosures)
                case .item(.tool(let tool), _):
                    ChatToolLineView(row: tool, disclosures: disclosures, cwd: cwd, onOpenFile: onOpenFile,
                                     onAttachReview: onAttachReview, onQuickPrompt: onQuickPrompt)
                }
            }
        }
        .padding(.leading, 12)
        .overlay(alignment: .leading) { Rectangle().fill(palette.line).frame(width: 1) }
        .padding(.leading, 4).padding(.top, 5).padding(.bottom, 4)
    }
}

private extension ChatProcessSegment {
    var disclosureID: String {
        switch self {
        case .item(let item, _): item.event.id
        case .collapsed(let gap): gap.key
        }
    }
}

struct ChatDisclosureLine<Label: View, Detail: View>: View {
    let id: String
    let accessibilityID: String
    let disclosures: ChatDisclosureStore
    var file: ChatToolFileTarget?
    var onOpenFile: ((ChatToolFileTarget) -> Void)?
    @ViewBuilder let label: () -> Label
    @ViewBuilder let detail: () -> Detail
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.chatRowWillResize) private var willResize

    var body: some View {
        let expanded = disclosures[id]
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 4) {
                Button {
                    willResize()
                    disclosures.set(id, open: !expanded)
                } label: {
                    HStack(spacing: 7) {
                        ChatDisclosureChevron(expanded: expanded).opacity(0.7)
                        label()
                    }
                    .lineLimit(1).font(.footnote).foregroundStyle(palette.secondary)
                    .frame(maxWidth: .infinity, minHeight: 26, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .disclosureHeader()
                .accessibilityValue(expanded ? lang.t("Expanded", zh: "已展开") : lang.t("Collapsed", zh: "已折叠"))
                .accessibilityIdentifier(accessibilityID)
                if let file, let onOpenFile {
                    Button { onOpenFile(file) } label: {
                        Image(systemName: "arrow.up.right").font(.caption.weight(.medium))
                            .foregroundStyle(palette.faint).frame(width: 30, height: 26).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("chat.openFile.\(id)")
                    .accessibilityLabel(lang.t("Open file", zh: "打开文件") + " " + file.displayPath)
                }
            }
            if expanded {
                detail().padding(.leading, 18).padding(.top, 2).padding(.bottom, 8)
            }
        }
    }
}

struct ChatThinkingLineView: View {
    let event: ChatRowEvent
    let disclosures: ChatDisclosureStore
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        ChatDisclosureLine(id: event.id, accessibilityID: "chat.thinking.\(event.id)", disclosures: disclosures) {
            Text(lang.t("Thinking", zh: "思考过程")).fontWeight(.medium)
        } detail: {
            ChatMarkdownView(source: event.text).font(.footnote).foregroundStyle(palette.secondary)
        }
    }
}

struct ChatToolLineView: View {
    let row: ChatToolRow
    let disclosures: ChatDisclosureStore
    var cwd: String?
    var onOpenFile: ((ChatToolFileTarget) -> Void)?
    var onAttachReview: ((ComposerContextAttachment) -> Void)?
    var onQuickPrompt: ((String) -> Void)?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let event = row.event
        let summary = ChatRowsEngine.toolSummary(name: event.name, input: event.text, zh: lang.isChinese, cwd: cwd)
        let file = onOpenFile == nil ? nil : ChatRowsEngine.toolFileTarget(name: event.name, input: event.text, cwd: cwd)
        let failed = ChatRowsEngine.isToolRowFailed(row)
        ChatDisclosureLine(id: event.id, accessibilityID: "chat.tool.\(event.id)",
                           disclosures: disclosures, file: file, onOpenFile: onOpenFile) {
            Text(summary.verb + (row.running ? "…" : "")).fontWeight(.medium).layoutPriority(1)
            if !summary.target.isEmpty {
                Text(summary.target).font(.caption.monospaced()).truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let receipt = row.approvalReceipt { badge(receipt) }
            if failed { ChatFailureLabel() }
        } detail: {
            VStack(alignment: .leading, spacing: 4) {
                let input = AgentToolSummary(name: event.name ?? "", input: event.text)
                if input.kind == .edit && !input.diff.isEmpty {
                    DiffBlock(lines: input.diff, truncated: input.diffTruncated,
                              defaultFilePath: file?.absolutePath ?? input.previewFilePath ?? input.detail,
                              onAttachReview: onAttachReview, onQuickPrompt: onQuickPrompt)
                        .id(input.diff)
                } else {
                    caption(lang.t("Input", zh: "输入"))
                    ChatCodeBlock(text: ChatRowsEngine.toolInputText(name: event.name, input: event.text))
                }
                if let result = row.result {
                    caption(lang.t("Output", zh: "输出"))
                    ChatCodeBlock(text: result.text, failed: failed)
                }
            }
        }
    }

    private func caption(_ text: String) -> some View {
        Text(text).font(.caption2).foregroundStyle(palette.faint)
    }

    private func badge(_ receipt: ChatApprovalReceiptModel) -> some View {
        let denied = receipt.denied == true || receipt.effect == .deny
        let fallback = denied ? lang.t("Denied", zh: "已拒绝") : lang.t("Approved", zh: "已批准")
        let answer = receipt.isSecret == true || receipt.answer.isEmpty ? fallback : receipt.answer
        let tint = denied ? palette.bad : palette.ok
        return Text((denied ? "✕ " : "✓ ") + answer)
            .font(.caption2.weight(.medium)).foregroundStyle(tint)
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(tint.opacity(0.14), in: Capsule())
            .layoutPriority(1)
            .accessibilityHint(receipt.title)
    }
}

private struct ChatFailureLabel: View {
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    var body: some View {
        Text(lang.t("failed", zh: "失败")).font(.caption).foregroundStyle(palette.bad).layoutPriority(2)
    }
}

private struct ChatCodeBlock: View {
    private static let heightLimit: CGFloat = 280
    let text: String
    var failed = false
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        // Fit against the code limit even when UIKit proposes the old cell
        // height. Only overflowing content needs a nested scroll view.
        ViewThatFits(in: .vertical) {
            content.fixedSize(horizontal: false, vertical: true)
            ScrollView { content }.frame(height: Self.heightLimit)
        }
        .frame(maxHeight: Self.heightLimit, alignment: .top)
        .fixedSize(horizontal: false, vertical: true)
        .background(palette.codeBackground, in: .rect(cornerRadius: 8))
        .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(palette.line, lineWidth: 1) }
        .clipShape(.rect(cornerRadius: 8))
    }

    private var content: some View {
        Text(verbatim: text.isEmpty ? "—" : text)
            .font(.caption.monospaced()).lineSpacing(3)
            .foregroundStyle(failed ? palette.bad : palette.ink)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10).padding(.vertical, 8)
    }
}

struct ChatOrphanResultRowView: View {
    let event: ChatRowEvent
    let disclosures: ChatDisclosureStore
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let failed = event.toolStatus == "failed" || event.failed == true
        ChatDisclosureLine(id: event.id, accessibilityID: "chat.result.\(event.id)", disclosures: disclosures) {
            Text(lang.t("Tool output", zh: "工具输出")).fontWeight(.medium)
            if failed { ChatFailureLabel() }
        } detail: {
            ChatCodeBlock(text: event.text, failed: failed)
        }
    }
}

struct ChatNoticeRowView: View {
    let event: ChatRowEvent
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        Text(event.text)
            .font(.caption).foregroundStyle(event.failed == true ? palette.bad : palette.faint)
            .multilineTextAlignment(.center).textSelection(.enabled)
            .padding(.horizontal, 16).frame(maxWidth: .infinity)
    }
}
