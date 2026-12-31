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
                        copyIcon("ellipsis")
                    }
                    .accessibilityLabel(lang.t("Message actions", zh: "消息操作"))
                    .accessibilityIdentifier("chat.message.menu.\(event.id)")
                } else {
                    Button(action: copy) { copyIcon("doc.on.doc") }
                        .accessibilityLabel(copied == nil ? lang.t("Copy", zh: "复制") : lang.t("Copied", zh: "已复制"))
                        .accessibilityIdentifier("chat.message.copy.\(event.id)")
                    Button(action: onQuote) { icon("quote.opening") }
                        .accessibilityLabel(lang.t("Quote", zh: "引用回复"))
                        .accessibilityIdentifier("chat.message.quote.\(event.id)")
                    if let onSpeak {
                        Button(action: onSpeak) { icon("speaker.wave.2") }
                            .accessibilityLabel(lang.t("Speak summary", zh: "语音朗读摘要"))
                            .accessibilityIdentifier("chat.message.speak.\(event.id)")
                    }
                    if let modelLabel, !modelLabel.isEmpty {
                        Text(modelLabel).font(.caption2).lineLimit(1)
                            .truncationMode(.middle).padding(.leading, 4)
                    }
                    if let at = event.at {
                        TimelineView(.everyMinute) { time in
                            if let value = Self.relativeTime(at: at, now: time.date, zh: lang.isChinese) {
                                Text(value).font(.caption2).lineLimit(1).padding(.leading, 6)
                            }
                        }
                    }
                }
            }
            .font(.footnote).foregroundStyle(palette.faint).buttonStyle(.plain)
            .task(id: copied) {
                guard copied != nil else { return }
                do { try await Task.sleep(for: .milliseconds(1500)) } catch { return }
                copied = nil
            }
        }
    }

    private func icon(_ name: String) -> some View {
        Image(systemName: name).frame(minWidth: 36, minHeight: 32).contentShape(Rectangle())
    }

    private func copyIcon(_ name: String) -> some View {
        icon(copied == nil ? name : "checkmark")
            .contentTransition(.symbolEffect(.replace))
            .foregroundStyle(copied == nil ? palette.faint : ChatAccent.green)
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.16), value: copied)
    }

    private func copy() {
        UIPasteboard.general.string = event.text
        MoshiHaptics.play(.selection)
        copied = UUID()
    }
}
