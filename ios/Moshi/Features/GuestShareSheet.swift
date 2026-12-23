import MoshiCore
import SwiftUI
import UIKit

/// Native modal sheet for creating, sharing, monitoring, and revoking a 24-hour
/// guest collaboration link for the active thread.
struct GuestShareSheet: View {
    @ObservedObject var store: GuestLinksStore
    let threadTitle: String

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dismiss) private var dismiss

    @State private var copiedFeedback = false
    @State private var confirmingRevoke = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    privacySummaryCard

                    if let error = store.lastError, !error.isEmpty {
                        errorBanner(error)
                    }

                    if let active = store.activeLinkForThread {
                        activeLinkCard(active)
                    } else {
                        createLinkCard
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 24)
            }
            .background(palette.sheet)
            .navigationTitle(lang.t("Share Guest Link", zh: "访客分享链接"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.t("Done", zh: "完成")) { dismiss() }
                        .accessibilityIdentifier("guestShare.done")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await store.refresh() }
                    } label: {
                        if store.isLoading {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(store.isLoading || store.isMutating)
                    .accessibilityLabel(lang.t("Refresh status", zh: "刷新状态"))
                }
            }
            .task {
                await store.refresh()
            }
            .alert(
                lang.t("Revoke Guest Link?", zh: "撤销访客链接？"),
                isPresented: $confirmingRevoke
            ) {
                Button(lang.t("Cancel", zh: "取消"), role: .cancel) {}
                Button(lang.t("Revoke Link", zh: "确认撤销"), role: .destructive) {
                    Task {
                        let revoked = await store.revokeActiveLink()
                        if revoked { Haptics.warning() }
                    }
                }
            } message: {
                Text(lang.t(
                    "The guest URL will immediately stop working and any unreviewed guest messages will be cleared.",
                    zh: "该访客链接将立即失效，未审批的访客留言也会被清除。"
                ))
            }
        }
    }

    // MARK: - Cards

    private var privacySummaryCard: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                Image(systemName: "shield.lefthalf.filled.badge.checkmark")
                    .font(.system(size: 19, weight: .semibold))
                    .foregroundStyle(palette.ok)
                    .frame(width: 34, height: 34)
                    .background(palette.ok.opacity(0.14), in: Circle())
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 2) {
                    Text(lang.t("Privacy-Filtered 24h Guest Access", zh: "24 小时隐私过滤访客模式"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                    Text(threadTitle)
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }

            VStack(alignment: .leading, spacing: 6) {
                privacyBullet(
                    icon: "eye.slash",
                    text: lang.t(
                        "Diffs, files, tool outputs, and credentials are stripped before guests see the thread.",
                        zh: "自动剥离代码 Diff、文件、工具输出与凭据，访客仅可见对话文本。"
                    )
                )
                privacyBullet(
                    icon: "checkmark.shield",
                    text: lang.t(
                        "Guest messages require your explicit approval before entering the thread.",
                        zh: "访客留言不会自动执行，必须经你手动批准才会发送进会话。"
                    )
                )
            }
        }
        .padding(14)
        .background(.ultraThinMaterial, in: shape)
        .background(palette.okBackground.opacity(0.55), in: shape)
        .overlay(shape.strokeBorder(palette.ok.opacity(0.30), lineWidth: 0.75))
        .accessibilityIdentifier("guestShare.privacySummary")
    }

    private func privacyBullet(icon: String, text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon)
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.ok)
                .frame(width: 16)
                .padding(.top, 2)
                .accessibilityHidden(true)
            Text(text)
                .font(.caption)
                .foregroundStyle(palette.ink2)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var createLinkCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text(lang.t("No Active Guest Link", zh: "当前没有生效中的访客链接"))
                    .font(.headline)
                    .foregroundStyle(palette.ink)
                Text(lang.t(
                    "Create a single-thread link valid for 24 hours. You can revoke it at any time.",
                    zh: "为当前会话生成一个 24 小时有效的访客链接，随时可以一键撤销。"
                ))
                .font(.subheadline)
                .foregroundStyle(palette.secondary)
                .fixedSize(horizontal: false, vertical: true)
            }

            Button {
                Haptics.tap()
                Task {
                    if await store.createLink() != nil {
                        Haptics.success()
                    } else {
                        Haptics.warning()
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    if store.isMutating {
                        ProgressView().controlSize(.small).tint(palette.onAccent)
                    } else {
                        Image(systemName: "link.badge.plus").font(.subheadline.weight(.semibold))
                    }
                    Text(lang.t("Create 24h Guest Link", zh: "创建 24 小时访客链接"))
                }
            }
            .buttonStyle(PrimaryCapsuleStyle())
            .disabled(store.isMutating)
            .accessibilityIdentifier("guestShare.create")
        }
        .padding(16)
        .glassSurface(radius: 18)
    }

    private func activeLinkCard(_ link: ActiveGuestLink) -> some View {
        let shareURL = store.shareURLForCreatedLink

        return VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                viewerStatusBadge(connected: link.viewerConnected)
                Spacer(minLength: 8)
                GuestLinkCountdownBadge(expiresAtMs: link.expiresAt)
            }

            if let shareURL {
                VStack(alignment: .leading, spacing: 8) {
                    Text(lang.t("Guest URL (shown once on creation)", zh: "访客链接（仅在创建时展示完整令牌）"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)

                    Text(shareURL.absoluteString)
                        .font(.caption.monospaced())
                        .foregroundStyle(palette.ink)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .accessibilityIdentifier("guestShare.urlText")

                    HStack(spacing: 10) {
                        ShareLink(item: shareURL) {
                            HStack(spacing: 6) {
                                Image(systemName: "square.and.arrow.up")
                                Text(lang.t("Share", zh: "分享"))
                            }
                        }
                        .buttonStyle(PrimaryCapsuleStyle())
                        .accessibilityIdentifier("guestShare.shareLink")

                        Button {
                            UIPasteboard.general.string = shareURL.absoluteString
                            Haptics.success()
                            copiedFeedback = true
                            Task {
                                try? await Task.sleep(for: .seconds(2))
                                copiedFeedback = false
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: copiedFeedback ? "checkmark" : "doc.on.doc")
                                Text(copiedFeedback ? lang.t("Copied", zh: "已复制") : lang.t("Copy URL", zh: "复制链接"))
                            }
                        }
                        .buttonStyle(SecondaryCapsuleStyle())
                        .accessibilityIdentifier("guestShare.copyURL")
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    Text(lang.t(
                        "An active guest link exists for this thread. Raw tokens are never stored in plaintext, so rotate the link if you need a fresh shareable URL.",
                        zh: "当前会话已有生效中的访客链接。系统不保存明文令牌，如需重新获取可分享 URL，可生成新链接（旧链接会自动失效）。"
                    ))
                    .font(.footnote)
                    .foregroundStyle(palette.secondary)
                    .fixedSize(horizontal: false, vertical: true)

                    Button {
                        Haptics.tap()
                        Task {
                            if await store.createLink() != nil {
                                Haptics.success()
                            }
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.triangle.2.circlepath")
                            Text(lang.t("Rotate & Create New Link", zh: "重置并生成新链接"))
                        }
                    }
                    .buttonStyle(SecondaryCapsuleStyle())
                    .disabled(store.isMutating)
                    .accessibilityIdentifier("guestShare.rotate")
                }
            }

            if !link.pendingMessages.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "tray.full.fill")
                        .font(.caption)
                        .foregroundStyle(palette.need)
                    Text(lang.t(
                        "\(link.pendingMessages.count) guest message(s) awaiting your approval in chat.",
                        zh: "聊天页中有 \(link.pendingMessages.count) 条访客留言等待你审批。"
                    ))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(palette.need)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(palette.needBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            Divider().overlay(palette.line)

            Button {
                confirmingRevoke = true
            } label: {
                HStack(spacing: 6) {
                    if store.isMutating {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "trash")
                    }
                    Text(lang.t("Revoke Link", zh: "撤销链接"))
                }
            }
            .buttonStyle(SecondaryCapsuleStyle(destructive: true))
            .disabled(store.isMutating)
            .accessibilityIdentifier("guestShare.revoke")
        }
        .padding(16)
        .glassSurface(radius: 18)
    }

    private func viewerStatusBadge(connected: Bool) -> some View {
        HStack(spacing: 6) {
            Circle()
                .fill(connected ? palette.okDot : palette.faint)
                .frame(width: 7, height: 7)
                .accessibilityHidden(true)
            Text(connected
                 ? lang.t("Viewer Connected", zh: "访客在线")
                 : lang.t("No Active Viewer", zh: "暂无访客在线"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(connected ? palette.ok : palette.secondary)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(connected ? palette.okBackground : palette.fill, in: Capsule())
        .accessibilityIdentifier("guestShare.viewerStatus")
    }

    private func errorBanner(_ message: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.subheadline)
                .foregroundStyle(palette.bad)
                .accessibilityHidden(true)
            Text(message)
                .font(.footnote.weight(.medium))
                .foregroundStyle(palette.bad)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(palette.badBackground, in: shape)
        .overlay(shape.strokeBorder(palette.bad.opacity(0.32), lineWidth: 0.75))
        .accessibilityIdentifier("guestShare.errorBanner")
    }
}

private struct GuestLinkCountdownBadge: View {
    let expiresAtMs: Int64

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let remaining = GuestLinkFormatting.remainingSeconds(expiresAtMs: expiresAtMs, now: context.date)
            let isExpired = remaining <= 0
            let isWarning = remaining <= 1800

            let foreground: Color = isExpired ? palette.bad : (isWarning ? palette.need : palette.secondary)
            let background: Color = isExpired ? palette.badBackground : (isWarning ? palette.needBackground : palette.fill)

            HStack(spacing: 4) {
                Image(systemName: isExpired ? "clock.badge.exclamationmark" : "timer")
                    .font(.caption2.weight(.semibold))
                    .accessibilityHidden(true)
                Text(isExpired
                     ? lang.t("Expired", zh: "已过期")
                     : GuestLinkFormatting.formatCountdown(remaining))
                    .font(.caption.weight(.semibold))
                    .monospacedDigit()
            }
            .foregroundStyle(foreground)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(background, in: Capsule())
        }
    }
}
