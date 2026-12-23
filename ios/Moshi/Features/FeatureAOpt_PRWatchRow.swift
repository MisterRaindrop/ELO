import SwiftUI
import MoshiCore

struct PRWatchRow: View {
    let watch: MobilePrWatchRecord
    let showRepoBadge: Bool
    let isBusy: Bool
    let onToggle: (Bool) -> Void
    let onDistill: () -> Void
    let onRemove: () -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let statusTone = PrWatchStatusStyle.tone(for: watch.lastStatus, enabled: watch.enabled, palette: palette)
        let checkedAt = watch.lastCheckedAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let updatedAt = watch.updatedAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let timestampRaw = checkedAt.isEmpty ? updatedAt : checkedAt
        let formattedTimestamp = timestampRaw.isEmpty ? "" : FeatureDateFormatter.format(timestampRaw, lang: lang)
        let trimmedStatus = watch.lastStatus?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 8) {
                Circle()
                    .fill(statusTone.dot)
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)

                Text("#\(watch.prNumber)")
                    .font(.subheadline.weight(.bold))
                    .monospacedDigit()
                    .foregroundStyle(watch.enabled ? palette.ink : palette.secondary)

                monochromeBadge(PrForgeOption.displayTitle(for: watch.forge))

                modeBadge(watch.mode)

                Spacer(minLength: 6)

                if isBusy {
                    ProgressView()
                        .controlSize(.small)
                        .tint(palette.secondary)
                } else {
                    Toggle(
                        "",
                        isOn: Binding(
                            get: { watch.enabled },
                            set: { next in
                                Haptics.select()
                                onToggle(next)
                            }
                        )
                    )
                    .labelsHidden()
                    .tint(palette.ok)
                    .disabled(!store.capabilities.contains("mobile:pr-watch-upsert"))
                    .accessibilityLabel(lang.t("Enable watch for PR #\(watch.prNumber)", zh: "切换 PR #\(watch.prNumber) 盯梢开关"))
                }
            }

            HStack(spacing: 8) {
                if !watch.branch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 10, weight: .semibold))
                        Text(watch.branch)
                            .font(.caption)
                            .lineLimit(1)
                    }
                    .foregroundStyle(palette.ink2)
                }

                if showRepoBadge {
                    let repoLabel = (PRWatchList.normalizePath(watch.repositoryPath) as NSString).lastPathComponent
                    if !repoLabel.isEmpty {
                        HStack(spacing: 4) {
                            Image(systemName: "folder")
                                .font(.system(size: 10))
                            Text(repoLabel)
                                .font(.caption2)
                                .lineLimit(1)
                        }
                        .foregroundStyle(palette.secondary)
                    }
                }

                Spacer(minLength: 4)
            }

            HStack(alignment: .center, spacing: 8) {
                if !trimmedStatus.isEmpty {
                    Text(trimmedStatus)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(statusTone.text)
                        .lineLimit(2)
                } else {
                    Text(watch.enabled
                        ? lang.t("Waiting for first check…", zh: "等待首次巡检…")
                        : lang.t("Paused", zh: "已暂停"))
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                }

                if !formattedTimestamp.isEmpty {
                    Text("· \(formattedTimestamp)")
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 6)

                if !showRepoBadge, watch.prNumber > 0, store.capabilities.contains("mobile:pr-distill") {
                    Button {
                        Haptics.select()
                        onDistill()
                    } label: {
                        Image(systemName: "sparkles")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(palette.ink2)
                            .frame(width: 28, height: 28)
                            .background(palette.fill, in: Circle())
                            .overlay(Circle().strokeBorder(palette.line, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(lang.t("Use PR #\(watch.prNumber) for knowledge distill", zh: "将 PR #\(watch.prNumber) 填入知识沉淀"))
                }

                Button {
                    Haptics.warning()
                    onRemove()
                } label: {
                    Image(systemName: "trash")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.bad)
                        .frame(width: 28, height: 28)
                        .background(palette.badBackground, in: Circle())
                        .overlay(Circle().strokeBorder(palette.bad.opacity(0.25), lineWidth: 0.5))
                }
                .buttonStyle(.plain)
                .disabled(isBusy || !store.capabilities.contains("mobile:pr-watch-remove"))
                .accessibilityLabel(lang.t("Remove watch for PR #\(watch.prNumber)", zh: "删除 PR #\(watch.prNumber) 盯梢"))
            }
        }
        .padding(.vertical, 4)
        .opacity(watch.enabled ? 1 : 0.72)
    }

    private func monochromeBadge(_ text: String) -> some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(palette.ink2)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(palette.fill, in: Capsule())
            .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
    }

    private func modeBadge(_ rawMode: String) -> some View {
        let normalized = PrWatchModeOption.normalized(rawMode)
        let isAuto = normalized == .autoSend
        let label = PrWatchModeOption.label(for: rawMode, in: lang)

        return Text(label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(isAuto ? palette.need : palette.ink)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(isAuto ? palette.needBackground : palette.fill, in: Capsule())
            .overlay(
                Capsule().strokeBorder(isAuto ? palette.needLine : palette.line, lineWidth: 0.5)
            )
    }
}

// MARK: - Supporting Types

enum PrForgeOption: String, CaseIterable, Identifiable, Sendable {
    case github
    case gitlab

    var id: String { rawValue }

    var displayTitle: String {
        switch self {
        case .github: "GitHub"
        case .gitlab: "GitLab"
        }
    }

    static func displayTitle(for raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "gitlab", "gl":
            return "GitLab"
        case "github", "gh":
            return "GitHub"
        default:
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "GitHub" : trimmed.capitalized
        }
    }
}

enum PrWatchModeOption: String, CaseIterable, Identifiable, Sendable {
    case notify
    case fill
    case autoSend = "auto-send"

    var id: String { rawValue }

    func title(in lang: ResolvedAppLanguage) -> String {
        switch self {
        case .notify: lang.t("Notify Only", zh: "仅通知")
        case .fill: lang.t("Fill Draft", zh: "填草稿")
        case .autoSend: lang.t("Auto-Send", zh: "自动发")
        }
    }

    func hint(in lang: ResolvedAppLanguage) -> String {
        switch self {
        case .notify:
            lang.t(
                "Sends alerts on CI or review changes without drafting or posting replies.",
                zh: "仅在 CI 或评审状态变化时通知你，不自动起草或回复。"
            )
        case .fill:
            lang.t(
                "Prepares suggested responses as drafts for your review before sending.",
                zh: "自动起草回应草稿，等你确认后再发送。"
            )
        case .autoSend:
            lang.t(
                "Automatically triggers follow-up actions when checks fail or feedback arrives.",
                zh: "收到 CI 失败或评审反馈时自动执行后续响应。"
            )
        }
    }

    static func normalized(_ raw: String) -> PrWatchModeOption? {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "notify", "notify-only", "notify_only":
            return .notify
        case "fill", "draft", "fill-draft", "fill_draft":
            return .fill
        case "auto-send", "auto_send", "autosend", "auto":
            return .autoSend
        default:
            return nil
        }
    }

    static func label(for raw: String, in lang: ResolvedAppLanguage) -> String {
        if let known = normalized(raw) {
            return known.title(in: lang)
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? PrWatchModeOption.notify.title(in: lang) : trimmed
    }
}

private enum PrWatchStatusStyle {
    struct Tone {
        let dot: Color
        let text: Color
    }

    static func tone(for rawStatus: String?, enabled: Bool, palette: Palette) -> Tone {
        guard enabled else {
            return Tone(dot: palette.faint, text: palette.secondary)
        }
        let lowered = rawStatus?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        if lowered.isEmpty {
            return Tone(dot: palette.runDot, text: palette.secondary)
        }
        if lowered.contains("fail")
            || lowered.contains("error")
            || lowered.contains("conflict")
            || lowered.contains("blocked")
            || lowered.contains("rejected")
            || lowered.contains("失败")
            || lowered.contains("冲突") {
            return Tone(dot: palette.bad, text: palette.bad)
        }
        if lowered.contains("pending")
            || lowered.contains("changes")
            || lowered.contains("review")
            || lowered.contains("wait")
            || lowered.contains("running")
            || lowered.contains("待")
            || lowered.contains("等待") {
            return Tone(dot: palette.needDot, text: palette.need)
        }
        if lowered.contains("pass")
            || lowered.contains("green")
            || lowered.contains("ok")
            || lowered.contains("clean")
            || lowered.contains("merged")
            || lowered.contains("approved")
            || lowered.contains("通过")
            || lowered.contains("已合并") {
            return Tone(dot: palette.okDot, text: palette.ok)
        }
        return Tone(dot: palette.runDot, text: palette.ink2)
    }
}
