import SwiftUI
import MoshiCore

enum InboxDisplayMode: String, CaseIterable, Identifiable, Sendable {
    case card
    case compact

    var id: String { rawValue }
}

/// Native ELO monochrome OLED inbox row supporting rich AI summary cards and a sleek 2-line compact mode.
struct InboxSummaryCardRow: View {
    let item: MobileInboxItem
    let sessionTitle: String?
    let preview: MobileActivityPreview?
    let isLoadingPreview: Bool
    let displayMode: InboxDisplayMode
    let aiSummaryEnabled: Bool
    let currentHostID: String?
    let approvalPhrase: String?
    let canInlineApprove: Bool
    let isBusy: Bool
    let onOpen: () -> Void
    let onReviewDiff: (() -> Void)?
    let onApprove: (() -> Void)?
    let onDeny: (() -> Void)?

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    init(
        item: MobileInboxItem,
        sessionTitle: String? = nil,
        preview: MobileActivityPreview? = nil,
        isLoadingPreview: Bool = false,
        displayMode: InboxDisplayMode = .card,
        aiSummaryEnabled: Bool = false,
        currentHostID: String? = nil,
        approvalPhrase: String? = nil,
        canInlineApprove: Bool = false,
        isBusy: Bool = false,
        onOpen: @escaping () -> Void,
        onReviewDiff: (() -> Void)? = nil,
        onApprove: (() -> Void)? = nil,
        onDeny: (() -> Void)? = nil
    ) {
        self.item = item
        self.sessionTitle = sessionTitle
        self.preview = preview
        self.isLoadingPreview = isLoadingPreview
        self.displayMode = displayMode
        self.aiSummaryEnabled = aiSummaryEnabled
        self.currentHostID = currentHostID
        self.approvalPhrase = approvalPhrase
        self.canInlineApprove = canInlineApprove
        self.isBusy = isBusy
        self.onOpen = onOpen
        self.onReviewDiff = onReviewDiff
        self.onApprove = onApprove
        self.onDeny = onDeny
    }

    // MARK: - Derived Display Values

    private var availablePreview: MobileActivityPreview? {
        guard let preview, preview.available else { return nil }
        return preview
    }

    private var isWaitingApproval: Bool {
        item.isApproval || (item.state == .waiting && canInlineApprove)
    }

    private var formattedModel: String? {
        Self.formatModelLabel(availablePreview?.model) ?? Self.formatModelLabel(item.model)
    }

    private var locationText: String? {
        let project: String? = {
            guard let dir = Self.trimmedNonEmpty(item.directory) else { return nil }
            let last = (dir as NSString).lastPathComponent
            return (last.isEmpty || last == "/") ? dir : last
        }()
        let branch = Self.trimmedNonEmpty(item.gitBranch)
        let parts = [project, branch].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private var crossHostName: String? {
        guard let hostName = Self.trimmedNonEmpty(item.hostName),
              let currentHostID,
              item.hostId != currentHostID
        else { return nil }
        return hostName
    }

    private var showReviewDiff: Bool {
        item.canReviewDiff == true && onReviewDiff != nil
    }

    private var showInlineApprovalButtons: Bool {
        canInlineApprove && (onApprove != nil || onDeny != nil)
    }

    private var cardSurfaceColor: Color {
        isWaitingApproval ? palette.needBackground : palette.card
    }

    private var cardBorderColor: Color {
        isWaitingApproval ? palette.needLine : palette.line
    }

    // MARK: - Body

    var body: some View {
        switch displayMode {
        case .card:
            cardBody
        case .compact:
            compactBody
        }
    }

    private var openButton: some View {
        Button {
            Haptics.select()
            onOpen()
        } label: {
            InboxSummaryContent(item: item, sessionTitle: sessionTitle, availablePreview: availablePreview, approvalPhrase: approvalPhrase,
                                isWaitingApproval: isWaitingApproval, displayMode: displayMode,
                                aiSummaryEnabled: aiSummaryEnabled, isLoadingPreview: isLoadingPreview,
                                compactFallback: displayMode == .compact ? locationText ?? crossHostName : nil,
                                palette: palette, lang: lang)
                .equatable()
        }
        .buttonStyle(.plain)
    }

    // MARK: - Card Mode

    private var cardBody: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 10) {
            openButton
            if showInlineApprovalButtons {
                approvalButtonsRow
            }

            let model = formattedModel
            let location = locationText
            let host = crossHostName
            if model != nil || location != nil || host != nil || showReviewDiff {
                cardFooter(model: model, location: location, hostName: host)
            }
        }
        .padding(14)
        .background(cardSurfaceColor, in: shape)
        .overlay(shape.strokeBorder(cardBorderColor, lineWidth: 0.5))
        .shadow(color: palette.shadow, radius: 8, y: 2)
    }

    private func cardFooter(model: String?, location: String?, hostName: String?) -> some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                if let model {
                    Text(model)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.ink2)
                        .lineLimit(1)
                        .fixedSize()
                        .padding(.horizontal, 6.5)
                        .padding(.vertical, 2.5)
                        .background(palette.fill, in: Capsule())
                }

                if let location {
                    Text(location)
                        .font(.caption2.monospaced())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                if let hostName {
                    Text(hostName)
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if showReviewDiff {
                reviewDiffButton
            }
        }
    }

    // MARK: - Compact Mode

    private var compactBody: some View {
        VStack(alignment: .leading, spacing: 8) {
            openButton

            if showInlineApprovalButtons {
                approvalButtonsRow
                    .padding(.leading, 44)
            }
        }
        .padding(.horizontal, isWaitingApproval ? 10 : 0)
        .padding(.vertical, isWaitingApproval ? 8 : 4)
        .background {
            if isWaitingApproval {
                let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
                shape.fill(palette.needBackground)
                    .overlay(shape.strokeBorder(palette.needLine, lineWidth: 0.5))
            }
        }
    }

    private var reviewDiffButton: some View {
        Button {
            Haptics.select()
            onReviewDiff?()
        } label: {
            HStack(spacing: 5) {
                Circle()
                    .fill(palette.diffBadge)
                    .frame(width: 6, height: 6)
                Text(lang.t("Diff", zh: "审 Diff"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.ink)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 4.5)
            .background(palette.fill, in: Capsule())
            .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isBusy)
        .fixedSize()
        .accessibilityLabel(lang.t("Review workspace diff", zh: "审工作区 Diff"))
    }

    private var approvalButtonsRow: some View {
        HStack(spacing: 8) {
            if let onApprove {
                Button {
                    Haptics.select()
                    onApprove()
                } label: {
                    Label(lang.t("Approve", zh: "批准"), systemImage: "checkmark")
                        .font(.caption.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent)
                .tint(palette.okDot)
                .disabled(isBusy)
            }

            if let onDeny {
                Button {
                    Haptics.select()
                    onDeny()
                } label: {
                    Label(lang.t("Deny", zh: "拒绝"), systemImage: "xmark")
                        .font(.caption.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                }
                .buttonStyle(.bordered)
                .tint(palette.bad)
                .disabled(isBusy)
            }
        }
    }

    // MARK: - Formatting Helpers

    /// Formats raw provider model identifiers (e.g. `"claude-sonnet-4-6-20260101"`)
    /// into a compact display label matching desktop `formatActivityModelLabel`.
    static func formatModelLabel(_ raw: String?) -> String? {
        guard let value = trimmedNonEmpty(raw) else { return nil }
        let lower = value.lowercased()

        if lower.hasPrefix("claude-") {
            let parts = lower.dropFirst("claude-".count).split(separator: "-")
            if parts.count >= 2 {
                let family = String(parts[0])
                if family == "opus" || family == "sonnet" || family == "haiku" {
                    let majorTokens = parts[1].split(separator: ".")
                    if let major = majorTokens.first, major.allSatisfy(\.isNumber), !major.isEmpty {
                        let titled = family.prefix(1).uppercased() + family.dropFirst()
                        if majorTokens.count >= 2, majorTokens[1].allSatisfy(\.isNumber), majorTokens[1].count <= 2 {
                            return "\(titled) \(major).\(majorTokens[1])"
                        }
                        if parts.count >= 3, parts[2].allSatisfy(\.isNumber), parts[2].count <= 2 {
                            return "\(titled) \(major).\(parts[2])"
                        }
                        return "\(titled) \(major)"
                    }
                }
            }
        }

        if lower.hasPrefix("gemini-") {
            let parts = lower.dropFirst("gemini-".count).split(separator: "-")
            if parts.count >= 2 {
                let version = String(parts[0])
                let variantParts = parts.dropFirst().prefix { token in
                    let str = String(token)
                    if str == "preview" || str == "exp" || str == "latest" { return false }
                    if str.count >= 4 && str.allSatisfy(\.isNumber) { return false }
                    return true
                }
                if !variantParts.isEmpty {
                    let variant = variantParts.map { part in
                        part.prefix(1).uppercased() + part.dropFirst()
                    }.joined(separator: " ")
                    return "Gemini \(version) \(variant)"
                }
            }
        }

        if lower.hasPrefix("gpt-") {
            let suffix = value.dropFirst(3)
            let formatted = "GPT\(suffix)"
            return formatted.count > 28 ? "\(formatted.prefix(27))…" : formatted
        }

        return value.count > 28 ? "\(value.prefix(27))…" : value
    }

    fileprivate static func trimmedNonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

/// Only the value-based label is equatable. Approval, review and navigation
/// callbacks stay on the parent so a refreshed action always uses live state.
private struct InboxSummaryContent: View, Equatable {
    let item: MobileInboxItem
    let sessionTitle: String?
    let availablePreview: MobileActivityPreview?
    let approvalPhrase: String?
    let isWaitingApproval: Bool
    let displayMode: InboxDisplayMode
    let aiSummaryEnabled: Bool
    let isLoadingPreview: Bool
    let compactFallback: String?
    let palette: Palette
    let lang: ResolvedAppLanguage

    var body: some View {
        let status = statusPillLabel
        switch displayMode {
        case .card: card(status: status)
        case .compact: compact(status: status)
        }
    }

    private func card(status: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            cardHeader(status: status)
            if let summary = summaryBody(status: status) {
                Text(summary)
                    .font(.footnote)
                    .foregroundStyle(item.state == .waiting || item.state == .failed ? palette.ink : palette.ink2)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            } else if isLoadingPreview && item.state != .running {
                InboxSummarySkeletonView(
                    label: lang.t("Loading summary…", zh: "正在读取摘要…")
                )
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private func compact(status: String) -> some View {
        let compactCutout = isWaitingApproval ? palette.needBackground : palette.background
        return HStack(alignment: .center, spacing: 10) {
            avatarView(cutoutColor: compactCutout)

            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(semanticTitle ?? item.title)
                        .font(.subheadline.weight(item.unread ? .semibold : .medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if let date = timestampDate {
                        relativeTimeView(date)
                    }

                    if item.unread {
                        Circle()
                            .fill(palette.needDot)
                            .frame(width: 6, height: 6)
                            .accessibilityLabel(lang.t("Unread", zh: "未读"))
                    }
                }

                HStack(spacing: 6) {
                    Text(status)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(statusForeground)
                        .fixedSize()

                    if showAiBadge {
                        aiBadgeView
                    }

                    if let snippet = summaryBody(status: status) ?? compactFallback {
                        Text(snippet)
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var resolvedSummarySource: InboxSummarySource? {
        availablePreview?.summarySource ?? item.summarySource
    }

    private var showAiBadge: Bool {
        aiSummaryEnabled && resolvedSummarySource == .llm
    }

    private var semanticTitle: String? {
        InboxSummaryCardRow.trimmedNonEmpty(sessionTitle)
            ?? InboxSummaryCardRow.trimmedNonEmpty(availablePreview?.title)
            ?? InboxSummaryCardRow.trimmedNonEmpty(item.summaryTitle)
    }

    private var progressText: String? {
        InboxSummaryCardRow.trimmedNonEmpty(availablePreview?.progress)
            ?? InboxSummaryCardRow.trimmedNonEmpty(item.summaryProgress)
    }

    private var statusPillLabel: String {
        switch item.state {
        case .waiting:
            switch item.waitingKind {
            case .permission: return lang.t("Approval", zh: "待审批")
            case .plan: return lang.t("Plan", zh: "待确认计划")
            case .question: return lang.t("Question", zh: "待回答")
            case .choice: return lang.t("Choice", zh: "待选择")
            case .bell: return lang.t("Bell", zh: "响铃提醒")
            case .waiting, nil: return lang.t("Needs you", zh: "等你处理")
            }
        case .running: return lang.t("Working", zh: "工作中")
        case .failed: return lang.t("Failed", zh: "失败")
        case .completed: return lang.t("Done", zh: "已完成")
        case .interrupted: return lang.t("Interrupted", zh: "已中断")
        case .idle: return sourceLabel
        case .unknown: return sourceLabel
        }
    }

    private var sourceLabel: String {
        switch item.source {
        case .session: lang.t("Session", zh: "会话")
        case .structuredChat: lang.t("Chat", zh: "对话")
        case .dailyChat: lang.t("Daily", zh: "日常")
        case .bot: "Bot"
        case .connectorAccess: lang.t("Access", zh: "连接器")
        }
    }

    private func summaryBody(status: String) -> String? {
        if let phrase = InboxSummaryCardRow.trimmedNonEmpty(approvalPhrase) {
            return phrase
        }
        if let text = InboxSummaryCardRow.trimmedNonEmpty(availablePreview?.summary)
            ?? InboxSummaryCardRow.trimmedNonEmpty(availablePreview?.text)
            ?? InboxSummaryCardRow.trimmedNonEmpty(item.summaryText) {
            return text
        }
        if let detail = InboxSummaryCardRow.trimmedNonEmpty(item.detail), detail != status {
            return detail
        }
        return nil
    }

    private var statusForeground: Color {
        switch item.state {
        case .waiting: palette.need
        case .running: palette.working
        case .completed: palette.ok
        case .failed: palette.bad
        case .interrupted, .idle, .unknown: palette.secondary
        }
    }

    private var statusBackground: Color {
        switch item.state {
        case .waiting:
            isWaitingApproval ? palette.need.opacity(0.14) : palette.needBackground
        case .running:
            palette.working.opacity(0.12)
        case .completed:
            palette.okBackground
        case .failed:
            palette.badBackground
        case .interrupted, .idle, .unknown:
            palette.fill
        }
    }

    private var avatarBackground: Color {
        if isWaitingApproval {
            return palette.need.opacity(0.14)
        }
        if item.source == .session || item.source == .structuredChat {
            let normalized = (item.agentType ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if normalized == "claude" || normalized == "claude-code" || normalized == "claudeagent" {
                return palette.claude.opacity(0.12)
            }
        }
        return palette.fill
    }

    private var timestampDate: Date? {
        guard item.timestamp > 0 else { return nil }
        return Date(timeIntervalSince1970: item.timestamp / 1_000)
    }

    private func cardHeader(status: String) -> some View {
        let title = semanticTitle
        return HStack(alignment: .top, spacing: 10) {
            avatarView(cutoutColor: isWaitingApproval ? palette.needBackground : palette.card)

            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(title ?? item.title)
                        .font(.subheadline.weight(item.unread ? .semibold : .medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if let date = timestampDate {
                        relativeTimeView(date)
                    }

                    if item.unread {
                        Circle()
                            .fill(palette.needDot)
                            .frame(width: 6, height: 6)
                            .accessibilityLabel(lang.t("Unread", zh: "未读"))
                    }
                }

                if let title, title != item.title, let subtitle = InboxSummaryCardRow.trimmedNonEmpty(item.title) {
                    Text(subtitle)
                        .font(.caption2.monospaced())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }

                HStack(spacing: 6) {
                    Text(status)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(statusForeground)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(statusBackground, in: Capsule())
                        .fixedSize()

                    if let progress = progressText {
                        Text(progress)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }

                    if showAiBadge {
                        aiBadgeView
                    }

                    if item.source == .connectorAccess {
                        HStack(spacing: 2) {
                            Text(lang.t("Details", zh: "查看详情"))
                            Image(systemName: "chevron.right")
                                .font(.system(size: 9, weight: .semibold))
                        }
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.secondary)
                    }
                }
            }
        }
    }

    private static let avatarFont = Font.system(size: 14, weight: .semibold)

    private func avatarView(cutoutColor: Color) -> some View {
        avatarGlyph
            .frame(width: 34, height: 34)
            .background(avatarBackground, in: .rect(cornerRadius: 9))
            .overlay(alignment: .bottomTrailing) {
                avatarStatusDot
                    .frame(width: 13, height: 13)
                    .background(cutoutColor, in: .circle)
                    .offset(x: 2, y: 2)
            }
            .accessibilityHidden(true)
    }

    @ViewBuilder
    private var avatarGlyph: some View {
        switch item.source {
        case .session:
            MoshiAgentBrandIcon(agentType: item.agentType, size: 16)
        case .structuredChat:
            if InboxSummaryCardRow.trimmedNonEmpty(item.agentType) != nil {
                MoshiAgentBrandIcon(agentType: item.agentType, size: 16)
            } else {
                Image(systemName: "bubble.left.and.bubble.right")
                    .font(Self.avatarFont)
                    .foregroundStyle(palette.ink)
            }
        case .bot:
            Image(systemName: "cpu")
                .font(Self.avatarFont)
                .foregroundStyle(palette.ink)
        case .dailyChat:
            Image(systemName: "bubble.left")
                .font(Self.avatarFont)
                .foregroundStyle(palette.ink)
        case .connectorAccess:
            Image(systemName: "person.badge.key")
                .font(Self.avatarFont)
                .foregroundStyle(isWaitingApproval ? palette.need : palette.ink)
        }
    }

    @ViewBuilder
    private var avatarStatusDot: some View {
        if item.state == .running {
            ProgressView()
                .tint(palette.working)
                .scaleEffect(0.48)
        } else if item.bell {
            Image(systemName: "bell.fill")
                .font(.system(size: 7.5, weight: .bold))
                .foregroundStyle(palette.needDot)
        } else {
            Circle()
                .fill(statusDotColor)
                .frame(width: 8, height: 8)
        }
    }

    private var statusDotColor: Color {
        switch item.state {
        case .waiting: palette.needDot
        case .running: palette.working
        case .completed: item.unread ? palette.okDot : palette.okDot.opacity(0.6)
        case .failed: palette.bad
        case .interrupted: palette.secondary
        case .idle, .unknown: palette.faint
        }
    }

    private var aiBadgeView: some View {
        Text("AI")
            .font(.system(size: 10, weight: .bold, design: .rounded))
            .foregroundStyle(palette.diffBadge)
            .padding(.horizontal, 5.5)
            .padding(.vertical, 2)
            .background(palette.diffBadge.opacity(0.14), in: Capsule())
            .overlay(Capsule().strokeBorder(palette.diffBadge.opacity(0.36), lineWidth: 0.5))
            .fixedSize()
            .accessibilityLabel(lang.t("AI summary", zh: "AI 智能摘要"))
    }

    private func relativeTimeView(_ date: Date) -> some View {
        TimelineView(.periodic(from: .now, by: 60)) { clock in
            Text(Self.relativeTime(date, now: clock.date, lang: lang))
                .font(.caption2.monospacedDigit())
                .foregroundStyle(palette.secondary)
                .fixedSize()
        }
    }

    private static let dayFormat = Date.FormatStyle.dateTime.month().day()

    private static func relativeTime(_ date: Date, now: Date, lang: ResolvedAppLanguage) -> String {
        let minutes = Int(max(0, now.timeIntervalSince(date)) / 60)
        if minutes == 0 { return lang.t("now", zh: "刚刚") }
        if minutes < 60 { return "\(minutes)m" }
        if minutes < 1_440 { return "\(minutes / 60)h" }
        if minutes < 10_080 { return "\(minutes / 1_440)d" }
        return date.formatted(dayFormat)
    }
}

/// Smooth pulsing placeholder shown while an unfolded inbox card is fetching its preview.
private struct InboxSummarySkeletonView: View {
    let label: String
    @Environment(\.moshiPalette) private var palette
    @State private var pulsing = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            RoundedRectangle(cornerRadius: 4, style: .continuous)
                .fill(palette.fill)
                .frame(height: 10)
                .frame(maxWidth: .infinity)
                .opacity(pulsing ? 0.45 : 0.95)

            HStack(spacing: 8) {
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(palette.fill)
                    .frame(width: 110, height: 10)
                    .opacity(pulsing ? 0.95 : 0.45)

                Text(label)
                    .font(.caption2)
                    .foregroundStyle(palette.secondary)
            }
        }
        .onAppear {
            withAnimation(.easeInOut(duration: 1.0).repeatForever(autoreverses: true)) {
                pulsing = true
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(label)
    }
}
