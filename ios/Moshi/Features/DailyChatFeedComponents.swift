import SwiftUI
import UIKit
import MoshiCore

struct DailyChatFeedBlockRow: View {
    let block: ChatDisplayRow
    let cache: DailyChatPresentationCache
    let onQuote: (String) -> Void
    let onOpenFile: (String, Int?) -> Void
    let onProceed: (ChatArtifactModel) async throws -> Void

    var body: some View {
        switch block {
        case .message(let event) where event.kind == "user":
            DailyChatUserBubble(event: event, images: cache.images[event.id] ?? [],
                                imageOnly: cache.imageOnly.contains(event.id),
                                disclosures: cache.disclosures, onQuote: { onQuote(event.text) })
                .padding(.top, cache.isFirst(event.id) ? 8 : 22)
                .padding(.bottom, 8)
        case .message(let event):
            DailyChatAssistantRow(event: event, disclosures: cache.disclosures,
                                  model: cache.turnEndRowKeys.contains(event.id) ? cache.modelLabel(event) : nil,
                                  onQuote: { onQuote(event.text) })
        case .process(let row):
            ChatProcessRowView(row: row, disclosures: cache.disclosures, cwd: cache.cwd,
                               onOpenFile: { onOpenFile($0.absolutePath, $0.line) })
        case .artifact(_, _, let artifact):
            ChatArtifactCardView(artifact: artifact, canProceed: cache.canProceed, busy: cache.busy,
                                 submissions: cache.submissions, onOpenFile: { onOpenFile($0, nil) }, onProceed: onProceed)
        case .result(let event):
            ChatOrphanResultRowView(event: event, disclosures: cache.disclosures)
        case .notice(let event):
            VStack(alignment: .leading, spacing: 6) {
                if !event.text.isEmpty { ChatNoticeRowView(event: event) }
                if let activity = event.turnActivity { DailyChatTurnActivityLog(id: event.id, activity: activity, disclosures: cache.disclosures) }
            }
        }
    }
}

private struct DailyChatUserBubble: View {
    let event: ChatRowEvent
    let images: [DailyChatImage]
    let imageOnly: Bool
    let disclosures: ChatDisclosureStore
    let onQuote: () -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.chatRowWillResize) private var willResize
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let expanded = disclosures[event.id]
        UserBubbleLayout {
            VStack(alignment: .trailing, spacing: 2) {
                VStack(alignment: .leading, spacing: 8) {
                    if !imageOnly {
                        let canExpand = event.collapsesInDailyFeed
                        if canExpand && !expanded {
                            Text(verbatim: event.text)
                                .font(ChatTypography.userBubble.font(for: typeSize))
                                .lineSpacing(ChatTypography.userBubbleLineSpacing)
                                .tracking(ChatTypography.userBubbleTracking)
                                .lineLimit(6)
                        } else {
                            ChatInlineText(text: ChatMarkdownCache.shared.linkified(for: event.text), style: .userBubble)
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                        }
                        if canExpand {
                            Button {
                                willResize()
                                disclosures.set(event.id, open: !expanded)
                            } label: {
                                Label(expanded ? lang.t("Collapse", zh: "收起") : lang.t("Expand", zh: "展开"),
                                      systemImage: expanded ? "chevron.up" : "chevron.down")
                                    .font(.caption.weight(.medium)).foregroundStyle(palette.ink2).frame(minHeight: 28)
                            }.buttonStyle(.plain)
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
                        .frame(height: 108)
                    }
                }
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 15)
                .padding(.vertical, 10)
                .chatGlassBubble()
                .contextMenu {
                    if !imageOnly {
                        Button(lang.t("Copy", zh: "复制"), systemImage: "doc.on.doc") {
                            UIPasteboard.general.string = event.text
                        }
                        Button(lang.t("Quote", zh: "引用回复"), systemImage: "quote.opening", action: onQuote)
                    }
                }
                if !imageOnly { ChatMessageActionsView(event: event, onQuote: onQuote) }
            }
        }
    }
}

private struct DailyChatAssistantRow: View {
    let event: ChatRowEvent
    let disclosures: ChatDisclosureStore
    let model: String?
    let onQuote: () -> Void
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !event.text.isEmpty { ChatMarkdownView(source: event.text, style: .body) }
            if let activity = event.turnActivity { DailyChatTurnActivityLog(id: event.id, activity: activity, disclosures: disclosures) }
            if let model {
                ChatMessageActionsView(event: event, onQuote: onQuote,
                                       onSpeak: { VoiceSummarySpeaker.shared.speakSummary(of: event.text) },
                                       modelLabel: model)
            }
        }
        .foregroundStyle(palette.ink)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct DailyChatTurnActivityLog: View {
    let id: String
    let activity: JSONValue
    let disclosures: ChatDisclosureStore
    @Environment(\.eloLanguage) private var lang

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        let edits = activity["edits"].array
        let checks = activity["checks"].array
        let reviews = activity["pullRequests"].array.compactMap { $0.string.flatMap { URL(string: $0) } }
        if !edits.isEmpty || !checks.isEmpty || !reviews.isEmpty || activity["partial"].bool {
            ChatDisclosureLine(id: "activity:" + id, accessibilityID: "dailyChat.activity.\(id)", disclosures: disclosures) {
                Label(lang.t("Turn activity", zh: "本轮操作"), systemImage: "list.bullet")
            } detail: {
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
                        Text(lang.t("Some activity could not be loaded.", zh: "部分操作记录未能读取"))
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                    }
                }
            }
        }
    }

    @ViewBuilder private func patchRow(_ edit: JSONValue) -> some View {
        let path = edit["path"].string ?? lang.t("File diff", zh: "文件差异")
        let patch = edit["patch"].string ?? ""
        let truncated = edit["truncated"].bool
        if patch.isEmpty && !truncated {
            Label(path, systemImage: "doc.text").font(.footnote)
        } else {
            let key = "activity:\(id):\(path)"
            ChatDisclosureLine(id: key, accessibilityID: key, disclosures: disclosures) {
                Label(path, systemImage: "doc.text").truncationMode(.middle)
            } detail: {
                if !patch.isEmpty { ChatCappedScroll(limit: 200) { ChatDiffCodeView(patch: patch) } }
                if truncated { ChatDockAlert(text: lang.t("Diff truncated", zh: "差异已截断"), caution: true) }
            }
        }
    }

    @ViewBuilder private func activityRow(title: String, icon: String, url: URL?) -> some View {
        if let url {
            Link(destination: url) {
                Label(title, systemImage: icon).font(.footnote).lineLimit(3)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        } else {
            Label(title, systemImage: icon).font(.footnote).lineLimit(3)
        }
    }
}

struct DailyChatRecoveryCardV2: View {
    let recovery: ChatRecoveryModel?
    let reason: String?
    let disabled: Bool
    let onRetry: () -> Void
    let onDismiss: () -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    private var retryLabel: String {
        if disabled { return lang.t("Continuing…", zh: "正在继续…") }
        if recovery?.continueAt != nil { return lang.t("Continue now", zh: "现在继续") }
        if let recovery, recovery.action != "retry" { return lang.t("Continue", zh: "继续") }
        return lang.t("Retry", zh: "重试")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(recovery?.text ?? reason ?? lang.t("Previous turn interrupted", zh: "上轮对话中断"))
                .font(.footnote).foregroundStyle(palette.secondary)
            HStack(spacing: 12) {
                Spacer(minLength: 0)
                Button(recovery?.continueAt == nil ? lang.t("Dismiss", zh: "忽略") : lang.t("Don't auto-continue", zh: "不自动继续"),
                       action: onDismiss)
                    .foregroundStyle(palette.secondary)
                Button(action: onRetry) {
                    Text(retryLabel).fontWeight(.medium).padding(.horizontal, 14).frame(minHeight: 32)
                        .foregroundStyle(.white).background(palette.chatAccentBlue, in: Capsule())
                }
            }.buttonStyle(.plain).font(.footnote).disabled(disabled)
        }
        .padding(12).background(palette.chatBubbleFill, in: .rect(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(palette.chatBubbleRing, lineWidth: 0.75))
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
