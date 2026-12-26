import SwiftUI
import UIKit
import MoshiCore

struct DailyChatFeedBlockRow: View {
    let block: DailyChatFeedBlock
    private let images: [DailyChatImage]
    let isLastActiveWorkGroup: Bool
    let modelFallback: String?

    init(block: DailyChatFeedBlock, imagesByEvent: [String: [DailyChatImage]], isLastActiveWorkGroup: Bool,
         modelFallback: String?) {
        self.block = block
        self.isLastActiveWorkGroup = isLastActiveWorkGroup
        self.modelFallback = modelFallback
        // A recycled cell must not keep the entire previous attachment window alive.
        images = imagesByEvent[block.id] ?? []
    }

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        switch block {
        case .user(let event):
            DailyChatUserBubble(event: event, images: images)
        case .assistant(let event):
            DailyChatAssistantRow(event: event, modelFallback: modelFallback)
        case .workGroup(_, let events):
            DailyChatWorkLogGroup(events: events, active: isLastActiveWorkGroup)
        case .notice(let event):
            VStack(alignment: .leading, spacing: 4) {
                if event.failed == true {
                    ErrorText(text: event.text)
                } else if !event.text.isEmpty {
                    ChatMarkdownView(source: event.text)
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                }
                // Some adapters publish turn receipts as a notice with no message text.
                if let activity = event.turnActivity {
                    DailyChatTurnActivityLog(activity: activity)
                }
            }
        }
    }
}

private struct DailyChatUserBubble: View {
    let event: DailyChatEvent
    let images: [DailyChatImage]

    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = false

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 2) {
                VStack(alignment: .leading, spacing: 8) {
                    if !event.text.isEmpty {
                        let canExpand = event.collapsesInDailyFeed
                        if canExpand && !expanded {
                            Text(verbatim: event.text)
                                .lineLimit(6)
                                .overlay(alignment: .bottom) {
                                    LinearGradient(colors: [palette.bubble.opacity(0), palette.bubble.opacity(0.82)],
                                                   startPoint: .top, endPoint: .bottom)
                                        .frame(height: 12)
                                        .allowsHitTesting(false)
                                        .accessibilityHidden(true)
                                }
                        } else {
                            ChatMarkdownView(source: event.text)
                        }
                        if canExpand {
                            Button {
                                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) {
                                    expanded.toggle()
                                }
                            } label: {
                                Label(expanded ? "收起" : "展开", systemImage: expanded ? "chevron.up" : "chevron.down")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(palette.ink2)
                                    .frame(minHeight: 28)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    if !images.isEmpty {
                        ScrollView(.horizontal) {
                            LazyHStack(spacing: 8) {
                                ForEach(images.indices, id: \.self) { index in
                                    DailyChatImagePreviewThumbnail(image: images[index], side: 108, cornerRadius: 14)
                                }
                            }
                        }
                        .scrollIndicators(.hidden)
                        .frame(maxWidth: CGFloat(images.count) * 116 - 8)
                    }
                }
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(palette.bubble, in: RoundedRectangle(cornerRadius: 18, style: .continuous))

                if !event.text.isEmpty {
                    DailyChatCopyButton(text: event.text)
                }
            }
        }
    }
}

private struct DailyChatAssistantRow: View {
    let event: DailyChatEvent
    let modelFallback: String?

    @Environment(\.moshiPalette) private var palette

    private var modelLabel: String {
        let label = AgentTranscript.shortModelName(event.model ?? "")
        return label.isEmpty ? AgentTranscript.shortModelName(modelFallback ?? "") : label
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !event.text.isEmpty {
                ChatMarkdownView(source: event.text)
            }
            if let activity = event.turnActivity {
                DailyChatTurnActivityLog(activity: activity)
            }
            let label = modelLabel
            if !event.text.isEmpty || !label.isEmpty {
                DailyChatAssistantFooter(text: event.text, model: label)
            }
        }
        .foregroundStyle(palette.ink)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.bottom, 8)
    }
}

struct DailyChatAssistantFooter: View {
    let text: String
    let model: String
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        HStack(spacing: 4) {
            if !text.isEmpty { DailyChatCopyButton(text: text) }
            if !model.isEmpty {
                Text(model).font(.caption2).foregroundStyle(palette.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

private struct DailyChatCopyButton: View {
    let text: String

    @Environment(\.moshiPalette) private var palette
    @State private var copyID: UUID?

    var body: some View {
        let copied = copyID != nil
        Button {
            UIPasteboard.general.string = text
            Haptics.success()
            copyID = UUID()
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.caption.weight(.medium))
                .foregroundStyle(copied ? palette.ok : palette.secondary)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copied ? "已复制" : "复制消息")
        .task(id: copyID) {
            guard let id = copyID else { return }
            try? await Task.sleep(for: .milliseconds(1_500))
            if !Task.isCancelled, copyID == id {
                copyID = nil
            }
        }
    }
}

private struct DailyChatWorkLogGroup: View {
    let events: [DailyChatEvent]
    let active: Bool

    private var summary: (title: String, icon: String, failed: Bool) {
        var calls = Set<String>()
        var unnamed = 0
        var firstName: String?
        var failed = false
        for event in events {
            failed = failed || event.failed == true
            guard event.kind != "thinking" else { continue }
            if let id = event.callID, !id.isEmpty { calls.insert(id) } else { unnamed += 1 }
            if firstName == nil, let name = event.name, !name.isEmpty { firstName = name }
        }
        let count = calls.count + unnamed
        if count == 0 { return (active ? "思考中…" : "已思考", "sparkles", failed) }
        if count == 1, let firstName { return (firstName, "wrench", failed) }
        return (active ? "正在执行 \(count) 项操作…" : "执行了 \(count) 项操作", "wrench", failed)
    }

    var body: some View {
        let summary = summary
        DailyChatWorkLogDisclosure(
            title: summary.title,
            systemImage: summary.icon,
            failed: summary.failed,
            active: active
        ) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(events) { event in
                    DailyChatWorkLogStep(event: event)
                }
            }
        }
    }
}

private struct DailyChatWorkLogStep: View {
    let event: DailyChatEvent

    var body: some View {
        let fallback: String = switch event.kind {
        case "thinking": "推理"
        case "result": "工具结果"
        default: "工具调用"
        }
        let title = event.name.flatMap { $0.isEmpty ? nil : $0 } ?? fallback
        let icon = event.kind == "thinking" ? "brain" : event.kind == "result" ? "terminal" : "wrench"
        if event.text.isEmpty {
            DailyChatWorkLogLabel(title: title, systemImage: icon, failed: event.failed == true)
        } else {
            DailyChatWorkLogDisclosure(title: title, systemImage: icon, failed: event.failed == true) {
                if event.text.contains("@@ -") {
                    GitDiffContent(diff: GitDiffParser.parse(event.text))
                        .frame(height: 200)
                } else {
                    ChatMarkdownView(source: event.text)
                        .font(.callout)
                        .padding(.bottom, 4)
                }
            }
        }
    }
}

private struct DailyChatWorkLogDisclosure<Content: View>: View {
    let title: String
    let systemImage: String
    var failed = false
    var active = false
    @ViewBuilder let content: () -> Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Button {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) {
                    expanded.toggle()
                }
            } label: {
                DailyChatWorkLogLabel(title: title, systemImage: systemImage, failed: failed,
                                      expanded: expanded, pulsing: active && !reduceMotion)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(expanded ? "已展开" : "已折叠")

            if expanded {
                content()
                    .padding(.leading, 22)
                    .transition(.opacity)
            }
        }
    }
}

private struct DailyChatWorkLogLabel: View {
    let title: String
    let systemImage: String
    var failed = false
    var expanded: Bool? = nil
    var pulsing = false

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: failed ? "exclamationmark.triangle" : systemImage)
                .font(.subheadline)
                .frame(minWidth: 16)
                .accessibilityHidden(true)
            Group {
                if pulsing {
                    Text(title)
                        .phaseAnimator([1.0, 0.62]) { view, opacity in
                            view.opacity(opacity)
                        } animation: { _ in
                            .easeInOut(duration: 0.9)
                        }
                } else {
                    Text(title)
                }
            }
            .font(.footnote.weight(.medium))
            .lineLimit(3)
            .truncationMode(.middle)

            if let expanded {
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .rotationEffect(.degrees(expanded ? 90 : 0))
                    .accessibilityHidden(true)
            }
        }
        .foregroundStyle(failed ? palette.bad : palette.ink2)
        .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
    }
}

private struct DailyChatTurnActivityLog: View {
    let activity: JSONValue

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        let edits = activity["edits"].array
        let checks = activity["checks"].array
        let reviews = activity["pullRequests"].array.compactMap { $0.string.flatMap { URL(string: $0) } }
        if !edits.isEmpty || !checks.isEmpty || !reviews.isEmpty || activity["partial"].bool {
            DailyChatWorkLogDisclosure(title: "本轮操作", systemImage: "list.bullet") {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(edits.enumerated()), id: \.offset) { _, edit in
                        patchRow(edit)
                    }
                    ForEach(Array(checks.enumerated()), id: \.offset) { _, check in
                        let title = [check["name"].string, check["state"].string]
                            .compactMap { $0 }.joined(separator: " · ")
                        activityRow(title: title, icon: "checkmark.circle", url: check["url"].string.flatMap { URL(string: $0) })
                    }
                    ForEach(Array(reviews.enumerated()), id: \.offset) { _, url in
                        activityRow(title: url.absoluteString, icon: "arrow.triangle.pull", url: url)
                    }
                    if activity["partial"].bool {
                        Text("部分操作记录未能读取")
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                    }
                }
            }
        }
    }

    @ViewBuilder private func patchRow(_ edit: JSONValue) -> some View {
        let path = edit["path"].string ?? "文件差异"
        let patch = edit["patch"].string ?? ""
        let truncated = edit["truncated"].bool
        if patch.isEmpty && !truncated {
            DailyChatWorkLogLabel(title: path, systemImage: "doc.text")
        } else {
            DailyChatWorkLogDisclosure(title: path, systemImage: "doc.text") {
                GitDiffContent(diff: GitDiffParser.parse(patch), truncated: truncated)
                    .frame(height: 200)
            }
        }
    }

    @ViewBuilder private func activityRow(title: String, icon: String, url: URL?) -> some View {
        if let url {
            Link(destination: url) {
                DailyChatWorkLogLabel(title: title, systemImage: icon)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        } else {
            DailyChatWorkLogLabel(title: title, systemImage: icon)
        }
    }
}

struct DailyChatPromptCardV2: View {
    let prompt: DailyChatPrompt
    let disabled: Bool
    let answer: (JSONValue) -> Void

    @Environment(\.moshiPalette) private var palette
    @State private var selection: Set<String> = []
    @State private var text = ""

    private var answerPayload: [String: JSONValue] {
        let options = prompt.options.filter { selection.contains($0.id) }
        var payload: [String: JSONValue] = [:]
        if !options.isEmpty {
            payload["optionIds"] = .array(options.map { .string($0.id) })
        }
        if prompt.allowsText == true, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["text"] = .string(text)
        }
        return payload
    }

    var body: some View {
        let payload = answerPayload
        VStack(alignment: .leading, spacing: 10) {
            Label(prompt.title, systemImage: prompt.kind == "permission" ? "lock.shield" : "questionmark.bubble")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
            if let detail = prompt.detail, !detail.isEmpty {
                ChatMarkdownView(source: detail)
                    .font(.callout)
            }
            ForEach(prompt.options, content: answerOption)
            if prompt.allowsText == true {
                TextField("输入回答", text: $text, axis: .vertical)
                    .lineLimit(1...5)
                    .padding(10)
                    .background(palette.card, in: RoundedRectangle(cornerRadius: 10))
            }
            Button(prompt.kind == "permission" ? "提交决定" : "提交回答") {
                answer(.object(payload))
            }
            .buttonStyle(PrimaryCapsuleStyle())
            .disabled(payload.isEmpty)
        }
        .disabled(disabled)
        .modifier(DailyChatAttentionCardStyle())
    }

    private func answerOption(_ option: DailyChatPrompt.Option) -> some View {
        let selected = selection.contains(option.id)
        return Button {
            if prompt.multiSelect != true {
                selection = [option.id]
            } else if selected {
                selection.remove(option.id)
            } else {
                selection.insert(option.id)
            }
        } label: {
            HStack(alignment: .top, spacing: 9) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(selected ? palette.need : palette.ink2)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(option.label)
                        .font(.subheadline.weight(.medium))
                    if let detail = option.description, !detail.isEmpty {
                        Text(detail).font(.caption).foregroundStyle(palette.ink2)
                    }
                    if option.recommended == true {
                        Text("建议").font(.caption2).foregroundStyle(palette.need)
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
            .background(selected ? palette.needBackground : palette.card, in: RoundedRectangle(cornerRadius: 12))
            .overlay {
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(selected ? palette.need : palette.needLine, lineWidth: 1)
            }
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct DailyChatRecoveryCardV2: View {
    let reason: String?
    let disabled: Bool
    let onRetry: () -> Void
    let onDismiss: () -> Void

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label {
                Text("上轮对话中断")
            } icon: {
                Image(systemName: "exclamationmark.circle")
                    .foregroundStyle(palette.need)
            }
            .font(.headline)
            .accessibilityAddTraits(.isHeader)
            if let reason, !reason.isEmpty {
                Text(reason)
                    .font(.callout)
                    .foregroundStyle(palette.ink2)
            }
            HStack(spacing: 8) {
                Button("忽略", action: onDismiss)
                    .buttonStyle(SecondaryCapsuleStyle())
                Button("重试", action: onRetry)
                    .buttonStyle(PrimaryCapsuleStyle())
            }
            .disabled(disabled)
        }
        .modifier(DailyChatAttentionCardStyle())
    }
}

private struct DailyChatAttentionCardStyle: ViewModifier {
    @Environment(\.moshiPalette) private var palette

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        content
            .foregroundStyle(palette.ink)
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(palette.needBackground, in: shape)
            .overlay {
                shape.strokeBorder(palette.needLine, lineWidth: 1)
                    .allowsHitTesting(false)
            }
    }
}

struct DailyChatEmptyConversationView: View {
    let provider: String
    let modelLabel: String
    let onPickModel: () -> Void
    let onSelectPrompt: (String) -> Void

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        VStack(spacing: 12) {
            DailyChatProviderBadge(provider: provider, size: 24)
                .frame(width: 58, height: 58)
                .background(palette.fill, in: Circle())
                .accessibilityHidden(true)
            Text("开始新对话")
                .font(.title3.weight(.semibold))
                .foregroundStyle(palette.ink)
                .accessibilityAddTraits(.isHeader)
            Button(action: onPickModel) {
                HStack(spacing: 6) {
                    Text(modelLabel.isEmpty ? "选择模型" : modelLabel)
                        .lineLimit(2)
                    Image(systemName: "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .accessibilityHidden(true)
                }
                .font(.footnote.weight(.medium))
                .padding(.horizontal, 12)
                .frame(minHeight: 36)
                .foregroundStyle(palette.ink)
                .background(palette.fill, in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityHint("打开模型选择")

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                    quickStartChips
                }
                .fixedSize(horizontal: true, vertical: false)
                VStack(spacing: 6) {
                    quickStartChips
                }
            }
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
    }

    private var quickStartChips: some View {
        ForEach(["帮我梳理一个方案", "总结今天的工作要点", "帮我写一段代码"], id: \.self) { prompt in
            Button {
                onSelectPrompt(prompt)
            } label: {
                Text(prompt)
                    .font(.caption.weight(.medium))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(palette.ink2)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .frame(minHeight: 34)
                    .overlay {
                        Capsule().strokeBorder(palette.line, lineWidth: 1)
                    }
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
        }
    }
}
