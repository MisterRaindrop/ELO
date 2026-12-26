import SwiftUI
import MoshiCore

// MARK: - Shared Settings-Grade Surfaces

/// Compact pill label shared by Knowledge Base filter chips and inline action pills: 12.5pt Medium.
enum KnowledgeTypography {
    static let pill = Font.system(size: 12.5, weight: .medium)
}

/// Knowledge Base card surface, identical to Settings groups: crisp `settingsCard` on the soft
/// backdrop, 16pt continuous corners, and a whisper shadow in light mode only.
private struct KnowledgeCardSurface: ViewModifier {
    let radius: CGFloat
    @Environment(\.moshiPalette) private var palette

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content
            .clipShape(shape)
            .background(
                shape
                    .fill(palette.settingsCard)
                    .shadow(color: Color.black.opacity(palette.dark ? 0 : 0.04), radius: 2, x: 0, y: 0.5)
            )
    }
}

/// Half-point separator in the same translucent line color as Settings rows.
private struct KnowledgeHairline: View {
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Rectangle()
            .fill(palette.subtleLine)
            .frame(height: 0.5)
            .accessibilityHidden(true)
    }
}

extension View {
    func knowledgeCardSurface(radius: CGFloat = 16) -> some View {
        modifier(KnowledgeCardSurface(radius: radius))
    }

    /// Inset hairline under a grouped row; the last row of a card has none.
    func knowledgeRowDivider(isLast: Bool) -> some View {
        overlay(alignment: .bottom) {
            if !isLast {
                KnowledgeHairline()
                    .padding(.horizontal, 14)
            }
        }
    }
}

/// Settings-row press feedback: the row washes to the soft backdrop instead of dimming its text.
private struct KnowledgeRowButtonStyle: ButtonStyle {
    @Environment(\.moshiPalette) private var palette

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? palette.bgSoft : Color.clear)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

// MARK: - Pending Entry Row

struct KnowledgePendingCard: View {
    let entry: MobileKnowledgeEntry
    let isLoading: Bool
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            KnowledgeEntryRow(entry: entry, showsStatus: false, showsSource: true, isLoading: isLoading)
        }
        .buttonStyle(KnowledgeRowButtonStyle())
        .disabled(isLoading)
    }
}

// MARK: - Search Result Row

struct KnowledgeSearchResultCard: View {
    let entry: MobileKnowledgeEntry
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            KnowledgeEntryRow(entry: entry, showsStatus: true, showsSource: false, isLoading: false)
        }
        .buttonStyle(KnowledgeRowButtonStyle())
    }
}

/// One anatomy for pending drafts and search hits so both lists scan identically:
/// badges and date, a 14pt title, a two-line excerpt, tags, then an optional source path.
private struct KnowledgeEntryRow: View {
    let entry: MobileKnowledgeEntry
    let showsStatus: Bool
    let showsSource: Bool
    let isLoading: Bool

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    KnowledgeKindBadge(kind: entry.kind)

                    if showsStatus {
                        KnowledgeStatusBadge(status: entry.status)
                    }

                    if let updatedAt = entry.updatedAt, !updatedAt.isEmpty {
                        Text(FeatureDateFormatter.format(updatedAt, lang: lang))
                            .font(EloTypography.settingsSubtitle)
                            .monospacedDigit()
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                }

                VStack(alignment: .leading, spacing: 3) {
                    Text(entry.title)
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.leading)
                        .lineLimit(2)

                    let summaryText = entry.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !summaryText.isEmpty {
                        Text(summaryText)
                            .font(EloTypography.settingsBody)
                            .lineSpacing(2.5)
                            .foregroundStyle(palette.secondary)
                            .multilineTextAlignment(.leading)
                            .lineLimit(2)
                    }
                }

                if !entry.tags.isEmpty {
                    KnowledgeTagStrip(tags: entry.tags, maxVisible: 4)
                }

                if showsSource, let source = entry.source?.trimmingCharacters(in: .whitespacesAndNewlines), !source.isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: "link")
                            .font(.system(size: 9.5, weight: .medium))
                            .foregroundStyle(palette.secondary)
                            .accessibilityHidden(true)
                        Text(source)
                            .font(EloTypography.settingsMono)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Group {
                if isLoading {
                    ProgressView().controlSize(.mini).tint(palette.secondary)
                } else {
                    EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                        .foregroundStyle(palette.muted)
                }
            }
            .frame(width: 14)
        }
        .padding(.leading, 14)
        .padding(.trailing, 12)
        .padding(.vertical, 12)
        .contentShape(Rectangle())
    }
}

// MARK: - Entry Detail Sheet

struct KnowledgeEntryDetailSheet: View {
    let content: KnowledgeEntryContent
    private var entry: MobileKnowledgeEntry { content.entry }
    let isReviewable: Bool
    let onReview: @MainActor (Bool) async throws -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var submittingApprove: Bool?
    @State private var reviewError: String?
    @State private var copiedBody = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    metadataCard

                    if content.showsSeparateSummary {
                        summaryCalloutCard
                    }

                    bodyMarkdownCard
                }
                .padding(.horizontal, 16)
                .padding(.top, 10)
                .padding(.bottom, 24)
            }
            .background(palette.bgSoft)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if isReviewable {
                    reviewActionBar
                }
            }
            .navigationTitle(KnowledgeEntryStyle.kindLabel(entry.kind, lang: lang))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Haptics.tap()
                        UIPasteboard.general.string = content.markdownBody
                        copiedBody = true
                        Task {
                            try? await Task.sleep(for: .seconds(1.5))
                            copiedBody = false
                        }
                    } label: {
                        Image(systemName: copiedBody ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(copiedBody ? palette.ok : palette.ink)
                    }
                    .accessibilityLabel(lang.t("Copy Content", zh: "复制正文"))
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Haptics.tap()
                        dismiss()
                    } label: {
                        Text(lang.t("Done", zh: "完成"))
                            .font(EloTypography.settingsButton.weight(.semibold))
                            .foregroundStyle(palette.ink)
                    }
                }
            }
        }
        .tint(palette.ink)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(palette.bgSoft)
    }

    private var metadataCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                KnowledgeKindBadge(kind: entry.kind)
                KnowledgeStatusBadge(status: entry.status)
                Spacer(minLength: 6)

                if let updatedAt = entry.updatedAt, !updatedAt.isEmpty {
                    Text(FeatureDateFormatter.format(updatedAt, lang: lang))
                        .font(EloTypography.settingsSubtitle)
                        .monospacedDigit()
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
            }

            Text(entry.title)
                .font(EloTypography.settingsTitle)
                .tracking(EloTypography.settingsTitleTracking)
                .lineSpacing(2)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)

            if !entry.tags.isEmpty {
                FeatureBadgeLayout() {
                    ForEach(entry.tags, id: \.self) { tag in
                        KnowledgeTagChip(text: "#\(tag)")
                    }
                }
            }

            if let source = entry.source?.trimmingCharacters(in: .whitespacesAndNewlines), !source.isEmpty {
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Image(systemName: "link")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundStyle(palette.secondary)
                        .accessibilityHidden(true)
                    Text(source)
                        .font(EloTypography.settingsMono)
                        .foregroundStyle(palette.secondary)
                        .textSelection(.enabled)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .knowledgeCardSurface()
    }

    private var summaryCalloutCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            EloSettingsSectionHeader(lang.t("Summary", zh: "摘要"))
                .padding(.horizontal, 12)

            Text(entry.summary)
                .font(EloTypography.settingsBody)
                .lineSpacing(2.5)
                .foregroundStyle(palette.ink2)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(14)
                .knowledgeCardSurface()
        }
    }

    private var bodyMarkdownCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            EloSettingsSectionHeader(lang.t("Content", zh: "详细内容"))
                .padding(.horizontal, 12)

            Group {
                if content.markdownBody.isEmpty {
                    Text(lang.t("No additional details.", zh: "暂无正文内容。"))
                        .font(EloTypography.settingsValue)
                        .foregroundStyle(palette.secondary)
                } else {
                    KnowledgeMarkdownBody(source: content.markdownBody)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .knowledgeCardSurface()
        }
    }

    private var reviewActionBar: some View {
        VStack(spacing: 10) {
            if let reviewError {
                let errShape = RoundedRectangle(cornerRadius: 12, style: .continuous)
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(palette.bad)
                        .padding(.top, 2)
                    Text(reviewError)
                        .font(EloTypography.settingsValue)
                        .foregroundStyle(palette.bad)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(palette.badBackground, in: errShape)
            }

            HStack(spacing: 10) {
                Button {
                    Task { await submit(approve: false) }
                } label: {
                    HStack(spacing: 6) {
                        if submittingApprove == false {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.bad)
                        } else {
                            Image(systemName: "xmark")
                                .font(.system(size: 11, weight: .bold))
                        }
                        Text(lang.t("Reject", zh: "驳回"))
                            .font(EloTypography.settingsButton)
                    }
                    .frame(maxWidth: .infinity, minHeight: 42)
                    .foregroundStyle(palette.bad)
                    .background(palette.badBackground, in: Capsule())
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(submittingApprove != nil)

                Button {
                    Task { await submit(approve: true) }
                } label: {
                    HStack(spacing: 6) {
                        if submittingApprove == true {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.onAccent)
                        } else {
                            Image(systemName: "checkmark")
                                .font(.system(size: 11, weight: .bold))
                        }
                        Text(lang.t("Approve", zh: "通过入库"))
                            .font(EloTypography.settingsButton)
                    }
                    .frame(maxWidth: .infinity, minHeight: 42)
                    .foregroundStyle(palette.onAccent)
                    .background(palette.accent, in: Capsule())
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(submittingApprove != nil)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 12)
        .background(palette.bgSoft)
        .overlay(alignment: .top) {
            KnowledgeHairline()
        }
    }

    private func submit(approve: Bool) async {
        guard submittingApprove == nil else { return }
        submittingApprove = approve
        reviewError = nil
        defer { submittingApprove = nil }

        do {
            try await onReview(approve)
            dismiss()
        } catch is CancellationError {
            return
        } catch {
            reviewError = error.localizedDescription
            Haptics.warning()
        }
    }
}

// MARK: - Generated Daily Report Sheet

struct KnowledgeReportSheet: View {
    let report: MobileKnowledgeReportResult

    @Environment(\.dismiss) private var dismiss
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var copied = false

    private var resolvedTitle: String {
        let trimmed = report.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? lang.t("Today's Work Summary", zh: "今日工作总结") : trimmed
    }

    private var resolvedSummary: String {
        report.summary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: "doc.text")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(palette.ink)
                            .accessibilityHidden(true)

                        VStack(alignment: .leading, spacing: 4) {
                            Text(resolvedTitle)
                                .font(EloTypography.settingsTitle)
                                .tracking(EloTypography.settingsTitleTracking)
                                .lineSpacing(2)
                                .foregroundStyle(palette.ink)
                                .fixedSize(horizontal: false, vertical: true)

                            if let generatedAt = report.generatedAt, !generatedAt.isEmpty {
                                Text(lang.t(
                                    "Generated · \(FeatureDateFormatter.format(generatedAt, lang: lang))",
                                    zh: "生成于 · \(FeatureDateFormatter.format(generatedAt, lang: lang))"
                                ))
                                .font(EloTypography.settingsSubtitle)
                                .monospacedDigit()
                                .foregroundStyle(palette.secondary)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .knowledgeCardSurface()

                    Group {
                        if resolvedSummary.isEmpty {
                            Text(lang.t(
                                "No summary text was returned for today.",
                                zh: "今日暂无可汇总的工作内容。"
                            ))
                            .font(EloTypography.settingsValue)
                            .foregroundStyle(palette.secondary)
                        } else {
                            KnowledgeMarkdownBody(source: resolvedSummary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .knowledgeCardSurface()
                }
                .padding(.horizontal, 16)
                .padding(.top, 10)
                .padding(.bottom, 28)
            }
            .background(palette.bgSoft)
            .navigationTitle(lang.t("Work Summary", zh: "工作总结"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Haptics.tap()
                        UIPasteboard.general.string = resolvedSummary.isEmpty ? resolvedTitle : "\(resolvedTitle)\n\n\(resolvedSummary)"
                        copied = true
                        Task {
                            try? await Task.sleep(for: .seconds(1.5))
                            copied = false
                        }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(copied ? palette.ok : palette.ink)
                    }
                    .accessibilityLabel(lang.t("Copy Summary", zh: "复制总结"))
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Haptics.tap()
                        dismiss()
                    } label: {
                        Text(lang.t("Done", zh: "完成"))
                            .font(EloTypography.settingsButton.weight(.semibold))
                            .foregroundStyle(palette.ink)
                    }
                }
            }
        }
        .tint(palette.ink)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(palette.bgSoft)
    }
}

// MARK: - Markdown Body, Badges, Tags & Helpers

/// Full readable Markdown on the Settings reading scale: 13.5pt paragraphs with 2.5pt leading.
/// The shared renderer draws headings, code, and tables in Dynamic Type text styles, so those are
/// pinned to their compact sizes here; otherwise 17–20pt headings tower over the fixed-size body.
private struct KnowledgeMarkdownBody: View {
    let source: String

    var body: some View {
        ChatMarkdownView(source: source)
            .font(EloTypography.settingsBody)
            .lineSpacing(2.5)
            .dynamicTypeSize(.xSmall)
    }
}

private struct KnowledgeKindBadge: View {
    let kind: String
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        HStack(spacing: 3.5) {
            Image(systemName: KnowledgeEntryStyle.kindSymbol(kind))
                .font(.system(size: 9.5, weight: .semibold))
            Text(KnowledgeEntryStyle.kindLabel(kind, lang: lang))
                .font(EloTypography.settingsBadge)
                .lineLimit(1)
        }
        .foregroundStyle(palette.ink)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(palette.fill, in: Capsule())
    }
}

private struct KnowledgeStatusBadge: View {
    let status: String
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let lower = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let style = resolveStyle(lower)

        HStack(spacing: 4) {
            Circle()
                .fill(style.dot)
                .frame(width: 5, height: 5)
            Text(style.label)
                .font(EloTypography.settingsBadge)
                .foregroundStyle(style.text)
                .lineLimit(1)
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(style.background, in: Capsule())
    }

    private func resolveStyle(_ lower: String) -> (label: String, dot: Color, text: Color, background: Color) {
        if KnowledgeEntryStyle.isPending(lower) {
            return (
                lang.t("Pending", zh: "待审核"),
                palette.needDot,
                palette.need,
                palette.needBackground
            )
        }
        switch lower {
        case "approved", "active", "published", "accepted", "stored":
            return (
                lang.t("Stored", zh: "已入库"),
                palette.okDot,
                palette.ok,
                palette.okBackground
            )
        case "rejected", "dismissed", "declined":
            return (
                lang.t("Rejected", zh: "已驳回"),
                palette.bad,
                palette.bad,
                palette.badBackground
            )
        default:
            return (
                status.isEmpty ? lang.t("Stored", zh: "已入库") : status,
                palette.faint,
                palette.secondary,
                palette.fill
            )
        }
    }
}

private struct KnowledgeTagChip: View {
    let text: String
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Text(text)
            .font(EloTypography.settingsBadge)
            .foregroundStyle(palette.ink2)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(palette.fill, in: Capsule())
    }
}

private struct KnowledgeTagStrip: View {
    let tags: [String]
    let maxVisible: Int
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        let shown = tags.prefix(maxVisible)
        let remaining = max(0, tags.count - shown.count)

        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                ForEach(shown, id: \.self) { tag in
                    KnowledgeTagChip(text: "#\(tag)")
                }
                if remaining > 0 {
                    Text("+\(remaining)")
                        .font(EloTypography.settingsBadge)
                        .monospacedDigit()
                        .foregroundStyle(palette.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(palette.fill, in: Capsule())
                }
            }
        }
    }
}

enum KnowledgeEntryStyle {
    static func isPending(_ status: String) -> Bool {
        let lower = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "pending" || lower == "draft" || lower == "proposed" || lower == "review"
    }

    static func kindLabel(_ kind: String, lang: ResolvedAppLanguage) -> String {
        switch kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "experience", "lesson", "note":
            return lang.t("Lesson", zh: "经验")
        case "skill", "skills":
            return "Skill"
        case "rule", "rules", "policy", "guideline":
            return lang.t("Rule", zh: "规则")
        case "report", "summary":
            return lang.t("Report", zh: "总结")
        case "wiki", "doc":
            return lang.t("Wiki", zh: "文档")
        default:
            let trimmed = kind.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? lang.t("Entry", zh: "条目") : trimmed.capitalized
        }
    }

    static func kindSymbol(_ kind: String) -> String {
        switch kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "experience", "lesson", "note":
            return "lightbulb"
        case "skill", "skills":
            return "wand.and.stars"
        case "rule", "rules", "policy", "guideline":
            return "checklist"
        case "report", "summary":
            return "doc.text"
        case "wiki", "doc":
            return "book.closed"
        default:
            return "doc"
        }
    }
}
