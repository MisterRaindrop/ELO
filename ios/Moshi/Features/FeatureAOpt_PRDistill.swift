import SwiftUI
import MoshiCore

@MainActor @Observable final class PRDistillForm {
    var number: String
    var title: String
    var notes = ""
    var submitting = false
    var result: MobilePrDistillResult?
    var error: String?

    init(number: String, title: String) {
        self.number = number
        self.title = title
    }
}

struct PRDistillSection: View {
    let hostID: String
    let repositoryPath: String
    let watches: [MobilePrWatchRecord]
    @Bindable var form: PRDistillForm
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    private var parsedDistillPrNumber: Int? {
        PrBabysitAndDistillSheet.parsePositiveInt(form.number)
    }

    private var canDistill: Bool {
        store.isRemote && store.capabilities.contains("mobile:pr-distill") && parsedDistillPrNumber != nil && !form.submitting
    }

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: 14) {
                Text(lang.t(
                    "Extract reusable lessons, pitfalls, and engineering rules from a PR directly into your Mac Knowledge Base pending review queue.",
                    zh: "从 PR 的讨论与代码改动中提炼可复用的经验、避坑点与工程规则，一键进入 Mac 端知识库待审核队列。"
                ))
                .font(.caption)
                .foregroundStyle(palette.secondary)
                .fixedSize(horizontal: false, vertical: true)

                if !watches.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(spacing: 6) {
                            let number = parsedDistillPrNumber
                            ForEach(watches) { watch in
                                let isMatched = number == watch.prNumber
                                Button {
                                    Haptics.select()
                                    form.number = String(watch.prNumber)
                                    form.error = nil
                                } label: {
                                    Text("PR #\(watch.prNumber)")
                                        .font(.caption2.weight(.semibold))
                                        .monospacedDigit()
                                        .foregroundStyle(isMatched ? palette.onAccent : palette.ink2)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(isMatched ? palette.accent : palette.fill, in: Capsule())
                                        .overlay(
                                            Capsule().strokeBorder(isMatched ? .clear : palette.line, lineWidth: 0.5)
                                        )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(lang.t("PR Number", zh: "PR 编号"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)

                    HStack(spacing: 6) {
                        Text("#")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(palette.secondary)
                        TextField(lang.t("Enter PR number", zh: "输入 PR 编号"), text: $form.number)
                            .keyboardType(.numberPad)
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(palette.ink)
                            .accessibilityIdentifier("prDistill.prNumber")
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(palette.line, lineWidth: 0.5)
                    )
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(lang.t("PR Title (Optional)", zh: "PR 标题（可选）"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)

                    TextField(lang.t("e.g. Fix race condition in sync queue", zh: "例如：修复同步队列竞态问题"), text: $form.title)
                        .font(.subheadline)
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(palette.line, lineWidth: 0.5)
                        )
                        .accessibilityIdentifier("prDistill.title")
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(lang.t("Notes / Takeaways (Optional)", zh: "补充笔记与结论（可选）"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)

                    TextField(
                        lang.t("Key debugging insight, trade-off, or rule to remember…", zh: "记录关键排查思路、权衡取舍或需沉淀的规范…"),
                        text: $form.notes,
                        axis: .vertical
                    )
                    .lineLimit(2...5)
                    .font(.subheadline)
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(palette.line, lineWidth: 0.5)
                    )
                    .accessibilityIdentifier("prDistill.notes")
                }

                if let message = form.error {
                    PRNoticeRow(text: message, isError: true) {
                        form.error = nil
                    }
                }

                if let result = form.result {
                    distillResultCard(result)
                }

                Button {
                    Haptics.tap()
                    Task { await distillToKnowledge() }
                } label: {
                    HStack(spacing: 8) {
                        if form.submitting {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.onAccent)
                        } else {
                            Image(systemName: "sparkles")
                                .font(.subheadline.weight(.semibold))
                        }
                        Text(form.submitting
                            ? lang.t("Distilling to Knowledge Base…", zh: "正在提炼入待审核队列…")
                            : lang.t("Distill to Review Queue", zh: "一键提炼入待审核队列"))
                    }
                }
                .buttonStyle(PrimaryCapsuleStyle())
                .disabled(!canDistill)
                .accessibilityIdentifier("prDistill.submitButton")
            }
            .padding(.vertical, 6)
            .listRowBackground(palette.card)
        } header: {
            ListHeader(title: lang.t("PR-to-Knowledge Flywheel", zh: "沉淀 PR 经验到知识库"))
        }
    }

    private func distillResultCard(_ result: MobilePrDistillResult) -> some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        let trimmedMessage = result.message?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 8) {
                Image(systemName: "checkmark.seal.fill")
                    .font(.subheadline)
                    .foregroundStyle(palette.ok)
                    .accessibilityHidden(true)

                Text(lang.t(
                    "Generated \(result.createdCount) knowledge draft\(result.createdCount == 1 ? "" : "s")",
                    zh: "已生成 \(result.createdCount) 条知识草稿"
                ))
                .font(.subheadline.weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(palette.ink)

                Spacer(minLength: 8)

                Button {
                    form.result = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
            }

            if !trimmedMessage.isEmpty {
                Text(trimmedMessage)
                    .font(.caption)
                    .foregroundStyle(palette.ink2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !result.titles.isEmpty {
                LazyVStack(alignment: .leading, spacing: 6) {
                    ForEach(result.titles.indices, id: \.self) { index in
                        let title = result.titles[index]
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "doc.text")
                                .font(.caption2)
                                .foregroundStyle(palette.secondary)
                                .padding(.top, 2)
                                .accessibilityHidden(true)
                            Text(title)
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(palette.ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(palette.card, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(palette.line, lineWidth: 0.5)
                )
            }
        }
        .padding(12)
        .background(palette.okBackground, in: shape)
        .overlay(shape.strokeBorder(palette.okDot.opacity(0.32), lineWidth: 0.5))
    }

    private func distillToKnowledge() async {
        guard canDistill, let prNumber = parsedDistillPrNumber else { return }
        let scope = store.connectionGeneration
        form.submitting = true
        form.error = nil
        defer { form.submitting = false }

        let cleanedHostID = hostID.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanedTitle = form.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanedNotes = form.notes.trimmingCharacters(in: .whitespacesAndNewlines)

        do {
            let result = try await store.distillMobilePrToKnowledge(
                hostID: cleanedHostID.isEmpty ? nil : cleanedHostID,
                repositoryPath: repositoryPath,
                prNumber: prNumber,
                title: cleanedTitle.isEmpty ? nil : cleanedTitle,
                summary: cleanedNotes.isEmpty ? nil : cleanedNotes
            )
            guard !Task.isCancelled, scope == store.connectionGeneration else { return }

            guard result.ok else {
                let fallback = lang.t(
                    "Unable to distill PR #\(prNumber) into the knowledge queue.",
                    zh: "未能将 PR #\(prNumber) 提炼至知识库待审核队列。"
                )
                let serverMsg = result.message?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                form.error = serverMsg.isEmpty ? fallback : serverMsg
                Haptics.warning()
                return
            }

            form.result = result
            Haptics.success()
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, scope == store.connectionGeneration else { return }
            form.error = error.localizedDescription
            Haptics.warning()
        }
    }
}

struct PRNoticeRow: View {
    let text: String
    let isError: Bool
    let onDismiss: () -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return HStack(alignment: .top, spacing: 10) {
            Image(systemName: isError ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                .font(.subheadline)
                .foregroundStyle(isError ? palette.bad : palette.ok)
                .padding(.top, 1)
                .accessibilityHidden(true)

            Text(text)
                .font(.footnote.weight(.medium))
                .foregroundStyle(isError ? palette.bad : palette.ok)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 8)

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondary)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(isError ? palette.badBackground : palette.okBackground, in: shape)
        .overlay(
            shape.strokeBorder(
                (isError ? palette.bad : palette.okDot).opacity(0.28),
                lineWidth: 0.5
            )
        )
    }
}
