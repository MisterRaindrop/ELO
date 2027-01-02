import MoshiCore
import SwiftUI

struct PromptStashRecovery: View {
    let scope: ConversationScope
    let currentScope: () -> ConversationScope?
    private let store = PromptStashStore.shared
    @State private var sources: [PromptStashStore.Recovery] = []
    @State private var confirmation: PromptStashStore.Recovery?
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(sources.filter { $0.destination == scope }) { source in
                Button {
                    confirmation = source
                } label: {
                    Label("核对旧暂存（\(source.entries.count)）· \(source.entries.first?.preview ?? "")",
                          systemImage: "tray.and.arrow.down")
                        .font(.caption).lineLimit(1)
                }
            }
            if let error { Text(error).font(.caption).foregroundStyle(.red) }
        }
        .task(id: scope) {
            error = nil
            sources = store.recoveries(for: scope)
        }
        .alert(item: $confirmation) { source in
            let target = source.destination
            return Alert(title: Text("将旧暂存合并到此 Agent？"),
                         message: Text("主机 \(target.hostID) · 会话 \(target.sessionID)\nAgent \(target.agentSessionID ?? target.transcriptIdentity ?? "")\n现有暂存会保留。超过 10 条的部分可稍后继续恢复。"),
                         primaryButton: .default(Text("确认合并")) {
                             guard currentScope() == target else { return }
                             do {
                                 try store.recover(source, into: target)
                                 error = nil
                             } catch { self.error = error.localizedDescription }
                             sources = store.recoveries(for: target)
                         }, secondaryButton: .cancel())
        }
    }
}

// MARK: - Prompt Stash Bar

/// Compact monochrome horizontal strip above the chat composer displaying stashed draft prompts
/// for the current session. Tapping a pill restores it into `draft` (swapping with the active draft
/// if non-empty); tapping `xmark` removes that stashed entry.
struct PromptStashBar: View {
    let sessionKey: String
    @Binding var draft: String
    var store: PromptStashStore = .shared

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let entries = store.entries(for: sessionKey)
        if !entries.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    countBadge(entries.count)

                    ForEach(entries, id: \.id) { entry in
                        stashPill(for: entry)
                    }

                    if entries.count > 1 {
                        clearAllButton
                    }
                }
                .padding(.horizontal, 2)
                .padding(.vertical, 1)
            }
            .tint(palette.ink)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("promptStash.bar")
        }
    }

    private func countBadge(_ count: Int) -> some View {
        HStack(spacing: 4) {
            Image(systemName: "tray.and.arrow.down")
                .font(.system(size: 11, weight: .semibold))
            Text("\(count)")
                .font(.caption2.weight(.semibold))
                .monospacedDigit()
        }
        .foregroundStyle(palette.secondary)
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(palette.fill, in: Capsule())
        .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(lang.t("\(count) stashed prompts", zh: "已暂存 \(count) 条草稿"))
        .accessibilityIdentifier("promptStash.count")
    }

    private func stashPill(for entry: PromptStashEntry) -> some View {
        let hasActiveDraft = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

        return HStack(spacing: 0) {
            Button {
                restoreOrSwap(entry)
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "bookmark.fill")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(palette.ink)
                    Text(entry.preview)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: 180, alignment: .leading)
                }
                .padding(.leading, 9)
                .padding(.trailing, 4)
                .padding(.vertical, 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(hasActiveDraft && !PromptStashStore.canStash(draft))
            .accessibilityLabel(
                hasActiveDraft
                    ? lang.t("Swap draft with stashed prompt: \(entry.preview)", zh: "与暂存草稿互换：\(entry.preview)")
                    : lang.t("Restore stashed prompt: \(entry.preview)", zh: "恢复暂存草稿：\(entry.preview)")
            )

            Button {
                Haptics.select()
                withAnimation(.snappy(duration: 0.2)) {
                    store.remove(id: entry.id, for: sessionKey)
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(palette.secondary)
                    .frame(width: 24, height: 26)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(lang.t("Remove stashed prompt", zh: "移除暂存草稿"))
        }
        .background(palette.card, in: Capsule())
        .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("promptStash.pill.\(entry.id)")
    }

    private var clearAllButton: some View {
        Button {
            Haptics.select()
            withAnimation(.snappy(duration: 0.2)) {
                store.clear(for: sessionKey)
            }
        } label: {
            Text(lang.t("Clear", zh: "清空"))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(palette.secondary)
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(palette.fill, in: Capsule())
                .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(lang.t("Clear all stashed prompts", zh: "清空所有暂存草稿"))
        .accessibilityIdentifier("promptStash.clearAll")
    }

    private func restoreOrSwap(_ entry: PromptStashEntry) {
        withAnimation(.snappy(duration: 0.2)) {
            guard let restored = store.restore(id: entry.id, replacing: draft, for: sessionKey) else { return }
            Haptics.select()
            draft = restored
        }
    }
}

// MARK: - Prompt Stash Button

/// Compact monochrome composer action button that stashes the current non-empty draft
/// into `PromptStashStore` with haptic feedback and clears the input field.
struct PromptStashButton: View {
    let sessionKey: String
    @Binding var draft: String
    var store: PromptStashStore = .shared
    var hideWhenEmpty: Bool = true

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let hasDraft = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let canStash = PromptStashStore.canStash(draft)
        if !hideWhenEmpty || hasDraft {
            Button {
                guard canStash else { return }
                if store.stash(draft, for: sessionKey) != nil {
                    Haptics.select()
                    withAnimation(.snappy(duration: 0.2)) {
                        draft = ""
                    }
                }
            } label: {
                Image(systemName: "tray.and.arrow.down")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(canStash ? palette.ink : palette.faint)
                    .frame(width: 30, height: 34)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .tint(palette.ink)
            .disabled(!canStash)
            .accessibilityLabel(lang.t("Stash draft", zh: "暂存草稿"))
            .accessibilityHint(
                lang.t(
                    "Saves the current draft above the composer for later",
                    zh: "将当前草稿暂存到输入框上方以便稍后恢复"
                )
            )
            .accessibilityIdentifier("promptStash.stashButton")
            .transition(.opacity.combined(with: .scale(scale: 0.92)))
        }
    }
}

// MARK: - Citation Chips Bar

/// Compact monochrome horizontal strip above the chat composer displaying quoted message citations
/// queued to attach to the next prompt.
struct CitationChipsBar: View {
    let citations: [MessageCitation]
    let onRemove: (String) -> Void
    let onClearAll: () -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if !citations.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(citations, id: \.id) { citation in
                        citationCard(for: citation)
                    }

                    if citations.count > 1 {
                        clearAllButton
                    }
                }
                .padding(.horizontal, 2)
                .padding(.vertical, 1)
            }
            .tint(palette.ink)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("citationChips.bar")
        }
    }

    private func citationCard(for citation: MessageCitation) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)

        return HStack(alignment: .center, spacing: 6) {
            Image(systemName: "quote.opening")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(palette.secondary)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 1) {
                Text(citation.roleLabel)
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)

                Text(citation.excerpt)
                    .font(ChatTypography.railSummary.font(for: typeSize))
                    .tracking(ChatTypography.quote.tracking)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .frame(maxWidth: 196, alignment: .leading)

            Button {
                Haptics.select()
                withAnimation(.snappy(duration: 0.2)) {
                    onRemove(citation.id)
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(palette.secondary)
                    .frame(width: 24, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(
                lang.t(
                    "Remove citation from \(citation.roleLabel)",
                    zh: "移除来自\(citation.roleLabel)的引用"
                )
            )
        }
        .padding(.leading, 9)
        .padding(.trailing, 3)
        .padding(.vertical, 5)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("citationChips.card.\(citation.id)")
    }

    private var clearAllButton: some View {
        Button {
            Haptics.select()
            withAnimation(.snappy(duration: 0.2)) {
                onClearAll()
            }
        } label: {
            Text(lang.t("Clear", zh: "清空"))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(palette.secondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(palette.fill, in: Capsule())
                .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(lang.t("Clear all citations", zh: "清空所有引用"))
        .accessibilityIdentifier("citationChips.clearAll")
    }
}
