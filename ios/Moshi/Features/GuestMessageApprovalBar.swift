import MoshiCore
import SwiftUI

/// Compact approval banner displayed above the composer in `SessionChatView`
/// when pending guest messages await explicit owner approval. Never auto-executes.
struct GuestMessageApprovalBar: View {
    let messages: [PendingGuestMessage]
    let isBusy: Bool
    var canApprove = true
    let error: String?
    let onApproveAndSend: (PendingGuestMessage) -> Void
    let onDismiss: (PendingGuestMessage) -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        if let first = messages.first {
            let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
            let author = first.authorName?.trimmingCharacters(in: .whitespacesAndNewlines)
            let displayAuthor = (author?.isEmpty == false) ? author! : lang.t("Guest", zh: "访客")
            let attachmentSummary = GuestLinkFormatting.formatAttachmentSummary(first.attachments)

            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Label {
                        Text(lang.t("Guest Message · \(displayAuthor)", zh: "访客留言 · \(displayAuthor)"))
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                    } icon: {
                        Image(systemName: "person.wave.2.fill")
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(palette.need)

                    Spacer(minLength: 6)

                    if messages.count > 1 {
                        Text("1 / \(messages.count)")
                            .font(.caption2.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(palette.need)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(palette.needBackground, in: Capsule())
                    }
                }

                if !first.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(first.text)
                        .font(.subheadline)
                        .foregroundStyle(palette.ink)
                        .lineLimit(4)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                if let attachmentSummary {
                    HStack(spacing: 5) {
                        Image(systemName: "paperclip")
                            .font(.caption2.weight(.semibold))
                        Text(attachmentSummary)
                            .font(.caption)
                            .lineLimit(1)
                    }
                    .foregroundStyle(palette.secondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(palette.fill, in: Capsule())
                }

                if let error, !error.isEmpty {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(palette.bad)
                        .lineLimit(2)
                }

                HStack(spacing: 8) {
                    Button {
                        Haptics.tap()
                        onDismiss(first)
                    } label: {
                        Text(lang.t("Dismiss", zh: "忽略"))
                            .font(.caption.weight(.semibold))
                            .frame(maxWidth: .infinity, minHeight: 34)
                            .foregroundStyle(palette.ink)
                            .background(palette.fill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy)
                    .accessibilityIdentifier("guestApproval.dismiss")

                    Button {
                        Haptics.tap()
                        onApproveAndSend(first)
                    } label: {
                        HStack(spacing: 6) {
                            if isBusy {
                                ProgressView()
                                    .controlSize(.mini)
                                    .tint(palette.onAccent)
                            } else {
                                Image(systemName: "checkmark.circle.fill")
                                    .font(.caption.weight(.semibold))
                            }
                            Text(lang.t("Approve & Send", zh: "批准并发送"))
                                .font(.caption.weight(.semibold))
                        }
                        .frame(maxWidth: .infinity, minHeight: 34)
                        .foregroundStyle(palette.onAccent)
                        .background(palette.accent, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy || !canApprove)
                    .accessibilityIdentifier("guestApproval.approve")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(.ultraThinMaterial, in: shape)
            .background(palette.needBackground.opacity(0.60), in: shape)
            .overlay(shape.strokeBorder(palette.needLine, lineWidth: 0.75))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("guestApproval.bar")
        }
    }
}

struct GuestApprovalRecovery: View {
    @ObservedObject var journal: GuestApprovalJournal
    let scope: ConversationScope
    let current: () -> ConversationScope?
    @State private var reviewing = false
    @State private var recoveryError: String?

    var body: some View {
        VStack(alignment: .leading) {
            if let error = recoveryError ?? journal.error { ErrorText(text: error) }
            if let record = journal.records.first(where: {
                $0.scope.session == scope.session && !journal.busy.contains($0.message.id)
            }) {
                let text = GuestLinkFormatting.formatApprovedPrompt(for: record.message)
                Button(record.message.status == .approved ? "访客消息已批准，检查投递状态" : "访客审批结果待核对") {
                    reviewing = true
                }
                .confirmationDialog("请先检查原会话和队列，避免重复发送", isPresented: $reviewing, titleVisibility: .visible) {
                    Button("加入当前草稿") {
                        guard current() == scope else { return }
                        Task {
                            do {
                                try await SessionScratch.importChat(id: "guest/" + record.message.id, text: text, scope: scope)
                                await journal.remove(record)
                                recoveryError = nil
                            } catch { recoveryError = error.localizedDescription }
                        }
                    }.disabled(current() != scope)
                    Button("删除本地记录", role: .destructive) { Task { await journal.remove(record) } }
                    Button("取消", role: .cancel) {}
                } message: {
                    Text("\(record.scope.hostID) · \(record.scope.sessionID)\n\(text.prefix(240))")
                }
            }
        }
        .task(id: scope.session) { await journal.refresh() }
    }
}
