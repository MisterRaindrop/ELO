import MoshiCore
import SwiftUI

struct ChatMessageActionsView: View {
    let event: ChatRowEvent
    let onQuote: () -> Void
    var onSpeak: (() -> Void)?
    var onRewind: (() -> Void)?
    var modelLabel: String?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var copied: UUID?

    nonisolated static func relativeTime(at: String?, now: Date, zh: Bool) -> String? {
        guard let at, let date = (try? Date(at, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
                ?? (try? Date(at, strategy: .iso8601)) else { return nil }
        let minutes = max(0, Int(now.timeIntervalSince(date)) / 60)
        switch minutes {
        case 0: return zh ? "刚刚" : "Just now"
        case 1..<60: return zh ? "\(minutes) 分钟前" : "\(minutes)m ago"
        case 60..<1440: return zh ? "\(minutes / 60) 小时前" : "\(minutes / 60)h ago"
        default: return zh ? "\(minutes / 1440) 天前" : "\(minutes / 1440)d ago"
        }
    }

    var body: some View {
        if event.pending != true {
            HStack(spacing: 0) {
                if event.kind == "user" {
                    Menu {
                        Button(lang.t("Copy", zh: "复制"), systemImage: "doc.on.doc", action: copy)
                        Button(lang.t("Quote", zh: "引用回复"), systemImage: "quote.opening", action: onQuote)
                        if let onRewind {
                            Button(lang.t("Checkpoints and rewind", zh: "快照与回滚"),
                                   systemImage: "clock.arrow.circlepath", action: onRewind)
                        }
                    } label: {
                        copyGlyph(.more)
                    }
                    .accessibilityLabel(lang.t("Message actions", zh: "消息操作"))
                    .accessibilityIdentifier("chat.message.menu.\(event.id)")
                } else {
                    Button(action: copy) { copyGlyph(.copy) }
                        .accessibilityLabel(copied == nil ? lang.t("Copy", zh: "复制") : lang.t("Copied", zh: "已复制"))
                        .accessibilityIdentifier("chat.message.copy.\(event.id)")
                    Button(action: onQuote) { ChatActionGlyph(kind: .quote) }
                        .accessibilityLabel(lang.t("Quote", zh: "引用回复"))
                        .accessibilityIdentifier("chat.message.quote.\(event.id)")
                    if let onSpeak {
                        Button(action: onSpeak) { ChatActionGlyph(kind: .speak) }
                            .accessibilityLabel(lang.t("Speak summary", zh: "语音朗读摘要"))
                            .accessibilityIdentifier("chat.message.speak.\(event.id)")
                    }
                    metadata
                }
            }
            .foregroundStyle(glyphInk)
            .buttonStyle(ChatActionButtonStyle())
            .task(id: copied) {
                guard copied != nil else { return }
                do { try await Task.sleep(for: .milliseconds(1500)) } catch { return }
                copied = nil
            }
        }
    }

    /// Secondary ink that stays above 4.5:1 on the chat canvas in both themes.
    private var glyphInk: Color {
        palette.increasedContrast ? palette.ink2 : palette.ink.opacity(palette.dark ? 0.76 : 0.72)
    }

    /// Model name and age. The name gives way first when the row is narrow.
    private var metadata: some View {
        let model = modelLabel.flatMap { $0.isEmpty ? nil : $0 }
        return HStack(spacing: 3) {
            if let model { Text(model).truncationMode(.middle) }
            if let at = event.at {
                TimelineView(.everyMinute) { time in
                    if let value = Self.relativeTime(at: at, now: time.date, zh: lang.isChinese) {
                        HStack(spacing: 3) {
                            if model != nil { Text(verbatim: "·").accessibilityHidden(true) }
                            Text(value)
                        }
                    }
                }
                .layoutPriority(1)
            }
        }
        .font(.caption2)
        .lineLimit(1)
        .foregroundStyle(palette.secondary)
        .padding(.leading, 4)
    }

    /// The idle glyph, swapped for a green check while the copy is being confirmed.
    private func copyGlyph(_ idle: EloLineIconKind) -> some View {
        ZStack {
            if copied == nil {
                ChatActionGlyph(kind: idle).transition(.scale(scale: 0.6).combined(with: .opacity))
            } else {
                // One thin stroke, so it needs extra weight to match the closed glyphs beside it.
                ChatActionGlyph(kind: .check, lineWidth: 2.25)
                    .foregroundStyle(palette.ok)
                    .transition(.scale(scale: 0.6).combined(with: .opacity))
            }
        }
        .animation(reduceMotion ? nil : .snappy(duration: 0.22), value: copied)
    }

    private func copy() {
        UIPasteboard.general.string = event.text
        MoshiHaptics.play(.selection)
        copied = UUID()
    }
}

/// One action glyph at the row's shared size and weight, centred in its tap target.
private struct ChatActionGlyph: View {
    let kind: EloLineIconKind
    var lineWidth: CGFloat = 1.95
    @ScaledMetric(relativeTo: .footnote) private var scaledSize: CGFloat = 19.5

    var body: some View {
        let size = min(max(scaledSize, 19.5), 44)
        // Three bare dots carry far less ink than an outlined glyph, so they are drawn larger.
        EloLineIcon(kind: kind, size: kind == .more ? size * 1.15 : size, lineWidth: lineWidth)
            .frame(minWidth: max(36, size + 12), minHeight: max(32, size + 10))
            .contentShape(Rectangle())
    }
}

/// Press feedback: a soft pill appears and the glyph dips into it. Reduce Motion keeps only the pill.
private struct ChatActionButtonStyle: ButtonStyle {
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.90 : 1)
            .background(configuration.isPressed ? palette.fill : .clear, in: Capsule())
            .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: configuration.isPressed)
    }
}
