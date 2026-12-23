import SwiftUI
import MoshiCore

// MARK: - Pending Entry Card

struct KnowledgePendingCard: View {
    let entry: MobileKnowledgeEntry
    let isLoading: Bool
    let onOpen: () -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)

        VStack(alignment: .leading, spacing: 0) {
            Button(action: onOpen) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        KnowledgeKindBadge(kind: entry.kind)

                        if let updatedAt = entry.updatedAt, !updatedAt.isEmpty {
                            Text(FeatureDateFormatter.format(updatedAt, lang: lang))
                                .font(.caption2)
                                .foregroundStyle(palette.secondary)
                                .lineLimit(1)
                        }

                        Spacer(minLength: 6)

                        if isLoading {
                            ProgressView().controlSize(.mini).tint(palette.secondary)
                        } else {
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(palette.faint)
                                .accessibilityHidden(true)
                        }
                    }

                    Text(entry.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.leading)
                        .lineLimit(2)

                    let summaryText = entry.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !summaryText.isEmpty {
                        Text(summaryText)
                            .font(.footnote)
                            .foregroundStyle(palette.ink2)
                            .multilineTextAlignment(.leading)
                            .lineLimit(3)
                    }

                    if !entry.tags.isEmpty {
                        KnowledgeTagStrip(tags: entry.tags, maxVisible: 4)
                    }

                    if let source = entry.source?.trimmingCharacters(in: .whitespacesAndNewlines), !source.isEmpty {
                        HStack(spacing: 5) {
                            Image(systemName: "link")
                                .font(.caption2)
                                .foregroundStyle(palette.secondary)
                                .accessibilityHidden(true)
                            Text(source)
                                .font(.caption2.monospaced())
                                .foregroundStyle(palette.secondary)
                                .lineLimit(1)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(14)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

        }
        .disabled(isLoading)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }
}

// MARK: - Search Result Card

struct KnowledgeSearchResultCard: View {
    let entry: MobileKnowledgeEntry
    let onOpen: () -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)

        Button(action: onOpen) {
            VStack(alignment: .leading, spacing: 9) {
                HStack(spacing: 6) {
                    KnowledgeKindBadge(kind: entry.kind)
                    KnowledgeStatusBadge(status: entry.status)

                    Spacer(minLength: 6)

                    if let updatedAt = entry.updatedAt, !updatedAt.isEmpty {
                        Text(FeatureDateFormatter.format(updatedAt, lang: lang))
                            .font(.caption2)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }

                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.faint)
                        .accessibilityHidden(true)
                }

                Text(entry.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .multilineTextAlignment(.leading)
                    .lineLimit(2)

                let summaryText = entry.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                if !summaryText.isEmpty {
                    Text(summaryText)
                        .font(.footnote)
                        .foregroundStyle(palette.ink2)
                        .multilineTextAlignment(.leading)
                        .lineLimit(3)
                }

                if !entry.tags.isEmpty {
                    KnowledgeTagStrip(tags: entry.tags, maxVisible: 4)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(palette.card, in: shape)
            .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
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
                .padding(.top, 14)
                .padding(.bottom, 24)
            }
            .background(palette.background)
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
                            .font(.subheadline.weight(.medium))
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
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(palette.ink)
                    }
                }
            }
        }
        .tint(palette.ink)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(palette.sheet)
    }

    private var metadataCard: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                KnowledgeKindBadge(kind: entry.kind)
                KnowledgeStatusBadge(status: entry.status)
                Spacer(minLength: 6)
            }

            Text(entry.title)
                .font(.title3.weight(.semibold))
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)

            if let updatedAt = entry.updatedAt, !updatedAt.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "clock")
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                        .accessibilityHidden(true)
                    Text(FeatureDateFormatter.format(updatedAt, lang: lang))
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                }
            }

            if let source = entry.source?.trimmingCharacters(in: .whitespacesAndNewlines), !source.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "link")
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                        .accessibilityHidden(true)
                    Text(source)
                        .font(.caption.monospaced())
                        .foregroundStyle(palette.secondary)
                        .textSelection(.enabled)
                }
            }

            if !entry.tags.isEmpty {
                FeatureBadgeLayout() {
                    ForEach(entry.tags, id: \.self) { tag in
                        Text("#\(tag)")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(palette.ink2)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(palette.fill, in: Capsule())
                            .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
                    }
                }
                .padding(.top, 2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }

    private var summaryCalloutCard: some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return VStack(alignment: .leading, spacing: 6) {
            Text(lang.t("Summary", zh: "摘要"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.secondary)
            Text(entry.summary)
                .font(.footnote)
                .foregroundStyle(palette.ink2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(palette.fill, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }

    private var bodyMarkdownCard: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 10) {
            Text(lang.t("Content", zh: "详细内容"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.secondary)

            if content.markdownBody.isEmpty {
                Text(lang.t("No additional details.", zh: "暂无正文内容。"))
                    .font(.footnote)
                    .foregroundStyle(palette.secondary)
            } else {
                ChatMarkdownView(source: content.markdownBody)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }

    private var reviewActionBar: some View {
        VStack(spacing: 10) {
            if let reviewError {
                let errShape = RoundedRectangle(cornerRadius: 10, style: .continuous)
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(palette.bad)
                        .padding(.top, 2)
                    Text(reviewError)
                        .font(.caption)
                        .foregroundStyle(palette.bad)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                }
                .padding(10)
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
                                .font(.caption.weight(.bold))
                        }
                        Text(lang.t("Reject", zh: "驳回"))
                            .font(.subheadline.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .foregroundStyle(palette.bad)
                    .background(palette.badBackground, in: Capsule())
                    .overlay(Capsule().strokeBorder(palette.bad.opacity(0.32), lineWidth: 0.5))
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
                                .tint(palette.okDot)
                        } else {
                            Image(systemName: "checkmark")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(palette.okDot)
                        }
                        Text(lang.t("Approve", zh: "通过入库"))
                            .font(.subheadline.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .foregroundStyle(palette.ok)
                    .background(palette.okBackground, in: Capsule())
                    .overlay(Capsule().strokeBorder(palette.okDot.opacity(0.38), lineWidth: 0.5))
                }
                .buttonStyle(.plain)
                .disabled(submittingApprove != nil)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 12)
        .background(palette.background)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(palette.line)
                .frame(height: 0.5)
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
                    let headerShape = RoundedRectangle(cornerRadius: 16, style: .continuous)
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            Image(systemName: "doc.text")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(palette.ink)
                                .accessibilityHidden(true)
                            Text(resolvedTitle)
                                .font(.headline)
                                .foregroundStyle(palette.ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        if let generatedAt = report.generatedAt, !generatedAt.isEmpty {
                            Text(lang.t(
                                "Generated · \(FeatureDateFormatter.format(generatedAt, lang: lang))",
                                zh: "生成于 · \(FeatureDateFormatter.format(generatedAt, lang: lang))"
                            ))
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .background(palette.card, in: headerShape)
                    .overlay(headerShape.strokeBorder(palette.line, lineWidth: 0.5))

                    let bodyShape = RoundedRectangle(cornerRadius: 16, style: .continuous)
                    VStack(alignment: .leading, spacing: 10) {
                        if resolvedSummary.isEmpty {
                            Text(lang.t(
                                "No summary text was returned for today.",
                                zh: "今日暂无可汇总的工作内容。"
                            ))
                            .font(.footnote)
                            .foregroundStyle(palette.secondary)
                        } else {
                            ChatMarkdownView(source: resolvedSummary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .background(palette.card, in: bodyShape)
                    .overlay(bodyShape.strokeBorder(palette.line, lineWidth: 0.5))
                }
                .padding(.horizontal, 16)
                .padding(.top, 14)
                .padding(.bottom, 28)
            }
            .background(palette.background)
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
                            .font(.subheadline.weight(.medium))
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
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(palette.ink)
                    }
                }
            }
        }
        .tint(palette.ink)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(palette.sheet)
    }
}

// MARK: - Badges, Tags & Helpers

private struct KnowledgeKindBadge: View {
    let kind: String
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: KnowledgeEntryStyle.kindSymbol(kind))
                .font(.caption2.weight(.semibold))
            Text(KnowledgeEntryStyle.kindLabel(kind, lang: lang))
                .font(.caption2.weight(.semibold))
        }
        .foregroundStyle(palette.ink)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(palette.fill, in: Capsule())
        .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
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
                .font(.caption2.weight(.semibold))
                .foregroundStyle(style.text)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(style.background, in: Capsule())
        .overlay(Capsule().strokeBorder(style.border, lineWidth: 0.5))
    }

    private func resolveStyle(_ lower: String) -> (label: String, dot: Color, text: Color, background: Color, border: Color) {
        if KnowledgeEntryStyle.isPending(lower) {
            return (
                lang.t("Pending", zh: "待审核"),
                palette.needDot,
                palette.need,
                palette.needBackground,
                palette.needLine
            )
        }
        switch lower {
        case "approved", "active", "published", "accepted", "stored":
            return (
                lang.t("Stored", zh: "已入库"),
                palette.okDot,
                palette.ok,
                palette.okBackground,
                palette.okDot.opacity(0.3)
            )
        case "rejected", "dismissed", "declined":
            return (
                lang.t("Rejected", zh: "已驳回"),
                palette.bad,
                palette.bad,
                palette.badBackground,
                palette.bad.opacity(0.28)
            )
        default:
            return (
                status.isEmpty ? lang.t("Stored", zh: "已入库") : status,
                palette.faint,
                palette.secondary,
                palette.fill,
                palette.line
            )
        }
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
            HStack(spacing: 6) {
                ForEach(shown, id: \.self) { tag in
                    Text("#\(tag)")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.ink2)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(palette.fill, in: Capsule())
                        .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
                }
                if remaining > 0 {
                    Text("+\(remaining)")
                        .font(.caption2.weight(.medium))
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
