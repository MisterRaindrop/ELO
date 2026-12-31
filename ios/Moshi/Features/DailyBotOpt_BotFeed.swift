import CryptoKit
import Foundation
import MoshiCore
import SwiftUI

extension JSONValue {
    /// The Mac's BotMessageRecord always carries a string ID. Keep legacy data without
    /// one displayable without using a position that shifts when history arrives.
    var botMessageID: String {
        if let id = self["id"].string, !id.isEmpty { return id }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let bytes = (try? encoder.encode(self)) ?? Data()
        let digest = SHA256.hash(data: bytes).prefix(12).map { String(format: "%02x", $0) }.joined()
        return "legacy-\(digest)"
    }
}

@Observable @MainActor final class BotMessageTimeline {
    private(set) var messages: [JSONValue] = []
    private(set) var canLoadEarlier = false
    @ObservationIgnored private var latest: [JSONValue] = []
    private let pageSize: Int

    init(pageSize: Int = 100) { self.pageSize = pageSize }

    /// Only a real Mac id may be sent as `beforeId`. Legacy rows still use a
    /// deterministic local id for SwiftUI diffing, but that value is not a
    /// server pagination cursor.
    var firstID: String? { serverID(in: messages) }

    private func serverID(in page: [JSONValue]) -> String? {
        page.lazy.compactMap { $0["id"].string }.first(where: { !$0.isEmpty })
    }

    /// Preserve the rows that scroll out of the Mac's rolling window. If two windows
    /// don't overlap, the old cursor cannot fill the gap, so page from the new one.
    @discardableResult func update(_ page: [JSONValue]) -> Bool {
        guard page != latest else { return false }
        var ids = Set<String>()
        let incoming = page.filter { ids.insert($0.botMessageID).inserted }
        if page.count >= pageSize, let overlap = latest.firstIndex(where: { ids.contains($0.botMessageID) }) {
            let prefix = messages.dropLast(latest.count - overlap)
            messages = prefix.filter { !ids.contains($0.botMessageID) } + incoming
            if prefix.isEmpty { canLoadEarlier = serverID(in: incoming) != nil }
        } else {
            // The server returns the most recent window, never a delta.
            // A short page is authoritative, including edits and deletions.
            messages = incoming
            canLoadEarlier = page.count >= pageSize && serverID(in: incoming) != nil
        }
        latest = incoming
        return true
    }

    @discardableResult func prepend(_ page: [JSONValue], before id: String) -> Bool {
        guard firstID == id else { return false }
        var ids = Set(messages.lazy.map(\.botMessageID))
        let older = page.filter { ids.insert($0.botMessageID).inserted }
        canLoadEarlier = page.count >= pageSize && serverID(in: older) != nil
        guard !older.isEmpty else { return false }
        messages = older + messages
        return true
    }
}

@Observable @MainActor final class BotScrollState {
    private(set) var following = true
    private(set) var unread = false
    @ObservationIgnored private var scrolling = false

    func phaseChanged(_ phase: ScrollPhase, nearBottom: Bool) {
        let wasScrolling = scrolling
        scrolling = phase == .interacting || phase == .decelerating
        if scrolling || (wasScrolling && phase == .idle) { follow(nearBottom) }
    }

    func follow(_ bottom: Bool) {
        if following != bottom { following = bottom }
        if bottom && unread { unread = false }
    }

    /// Returns whether a non-animated pin is appropriate for this change.
    func tailChanged(from previous: String?, to next: String?) -> Bool {
        guard next != previous else { return false }
        guard previous != nil, next != nil else {
            follow(true)
            return next != nil
        }
        if following && !scrolling { return true }
        follow(false)
        unread = true
        return false
    }

}

extension ChatFeedRowItem {
    static func botMessage(_ message: JSONValue, sender: String, context: Int, busy: Bool) -> Self {
        var hasher = Hasher()
        hasher.combine(message)
        hasher.combine(context)
        hasher.combine(busy)
        hasher.combine(sender)
        let kind = message["meta"]["kind"].string ?? ""
        let decided = kind == "approval" && message["meta"]["decision"].string != nil
        let markdown = message["sender"].string == "bot" && !decided ? message["text"].string : nil
        let native = (kind.isEmpty || kind == "reply") && markdown?.isEmpty == false
        return .init(id: message.botMessageID, contentSignature: hasher.finalize(),
                     proseText: native ? markdown : nil, accessory: native ? .sender(sender) : nil,
                     prefetchText: markdown)
    }
}

/// UIKit-backed rows keep message identity and preserve the viewport while a
/// rolling Mac page is extended above it. The SwiftUI card is still the row
/// content, so card actions and accessibility remain unchanged.
struct BotMessageCollectionView: View {
    let messages: [JSONValue]
    let context: BotCardContext
    let senderNames: [String: String]
    let actions: BotCardActions
    let busy: Bool
    let isReplying: Bool
    let canLoadEarlier: Bool
    let loadingEarlier: Bool
    let state: BotScrollState
    let contextSignature: Int
    let onLoadEarlier: () -> Void
    let scrollCommand: ChatFeedScrollCommand?
    let onScrollCommandConsumed: () -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.eloLanguage) private var language
    @Environment(\.moshiPalette) private var palette
    @Environment(\.openURL) private var openURL

    private var messagesByID: [String: JSONValue] {
        Dictionary(uniqueKeysWithValues: messages.map { ($0.botMessageID, $0) })
    }

    private var rows: [ChatFeedRowItem] {
        var result: [ChatFeedRowItem] = []
        if canLoadEarlier {
            result.append(.init(id: "bot.earlier", contentSignature: loadingEarlier ? 1 : 0))
        }
        result.append(contentsOf: messages.map { message in
            ChatFeedRowItem.botMessage(message, sender: senderName(message), context: contextSignature, busy: busy)
        })
        if isReplying { result.append(.init(id: "bot.replying", contentSignature: contextSignature)) }
        return result
    }

    var body: some View {
        let lookup = messagesByID
        ChatFeedCollectionView(
            items: rows, dark: palette.dark, spacing: 22, horizontalInset: 18, verticalInset: 18,
            leadingMargin: 0, trailingMargin: 0, startAtBottom: true,
            accessibilityID: "remoteBot.messages", scrollCommand: scrollCommand,
            onVisibleIDsChanged: nil,
            onAtBottomChanged: { state.follow($0) },
            onUserScrollingChanged: { scrolling in
                state.phaseChanged(scrolling ? .interacting : .idle, nearBottom: state.following)
            },
            followsBottom: { state.following && !loadingEarlier }, onTapBackground: nil,
            onOpenURL: { openURL($0) }, onOpenFile: nil, onCopyText: { UIPasteboard.general.string = $0 },
            onSpeakText: { VoiceSummarySpeaker.shared.speakSummary(of: $0) }
        ) { id in
            row(id, messagesByID: lookup)
                .environment(store)
                .environment(\.eloLanguage, language)
                .environment(\.moshiPalette, palette)
                .environment(\.openURL, openURL)
                .tint(palette.link)
        }
        .overlay(alignment: .bottom) {
            if !state.following {
                Button {
                    state.follow(true)
                    onScrollCommandConsumed()
                } label: {
                    Label(state.unread ? "有新消息" : "回到底部", systemImage: "arrow.down")
                        .font(.subheadline.weight(.semibold))
                        .padding(.horizontal, 14).frame(minHeight: 44)
                        .background(.regularMaterial, in: Capsule())
                }
                .accessibilityIdentifier("bot.scrollToLatest")
                .padding(.bottom, 8)
            }
        }
    }

    @ViewBuilder private func row(_ id: String, messagesByID: [String: JSONValue]) -> some View {
        switch id {
        case "bot.earlier":
            HStack(spacing: 8) {
                Button("加载更早的消息", systemImage: "arrow.up", action: onLoadEarlier)
                    .disabled(loadingEarlier)
                if loadingEarlier { ProgressView().controlSize(.small) }
            }
        case "bot.replying":
            HStack(spacing: 8) { ProgressView().controlSize(.small); Text("正在回复").font(.caption) }
                .foregroundStyle(palette.secondary)
        default:
            if let message = messagesByID[id] {
                BotMessageView(message: message, senderName: senderName(message), context: context,
                               actions: actions, busy: busy)
            }
        }
    }

    private func senderName(_ message: JSONValue) -> String {
        if let id = message["senderBotId"].string { return senderNames[id] ?? "Bot" }
        return message["sender"].string == "me" ? "你" : "Bot"
    }
}

struct PreviewBotMessageCollectionView: View {
    let messages: [ChatMessage]
    let botName: String
    let state: BotScrollState
    @Environment(\.moshiPalette) private var palette
    @Environment(\.openURL) private var openURL

    private var messagesByID: [String: ChatMessage] {
        Dictionary(uniqueKeysWithValues: messages.map { ($0.id, $0) })
    }

    private var rows: [ChatFeedRowItem] {
        if messages.isEmpty { return [.init(id: "bot.preview.empty", contentSignature: botName.hashValue)] }
        return messages.map { message in
            var hasher = Hasher()
            hasher.combine(message.id)
            hasher.combine(message.author)
            hasher.combine(message.text)
            hasher.combine(message.createdAt)
            return .init(id: message.id, contentSignature: hasher.finalize())
        }
    }

    var body: some View {
        let lookup = messagesByID
        ChatFeedCollectionView(
            items: rows, dark: palette.dark, spacing: 22, horizontalInset: 20, verticalInset: 24,
            leadingMargin: 0, trailingMargin: 0, startAtBottom: true,
            centersShortContent: messages.isEmpty, accessibilityID: "bot.preview.messages",
            scrollCommand: nil, onVisibleIDsChanged: nil,
            onAtBottomChanged: { state.follow($0) },
            onUserScrollingChanged: { state.phaseChanged($0 ? .interacting : .idle, nearBottom: state.following) },
            followsBottom: { state.following }, onTapBackground: nil, onOpenURL: { openURL($0) }, onOpenFile: nil,
            onCopyText: { UIPasteboard.general.string = $0 },
            onSpeakText: { VoiceSummarySpeaker.shared.speakSummary(of: $0) }
        ) { id in
            row(id, messagesByID: lookup)
                .environment(\.moshiPalette, palette)
                .environment(\.openURL, openURL)
        }
        .onChange(of: messages.last?.id) { previous, next in
            _ = state.tailChanged(from: previous, to: next)
        }
        .overlay(alignment: .bottom) {
            if !state.following {
                Button { state.follow(true) } label: {
                    Label(state.unread ? "有新消息" : "回到底部", systemImage: "arrow.down")
                        .font(.subheadline.weight(.semibold)).padding(.horizontal, 14).frame(minHeight: 44)
                        .background(.regularMaterial, in: Capsule())
                }
                .accessibilityIdentifier("bot.scrollToLatest").padding(.bottom, 8)
            }
        }
    }

    @ViewBuilder private func row(_ id: String, messagesByID: [String: ChatMessage]) -> some View {
        if id == "bot.preview.empty" {
            VStack(spacing: 12) {
                Image(systemName: "bubble.left.and.sparkles").font(.system(size: 34)).foregroundStyle(palette.secondary)
                Text("有什么可以帮忙？").font(.title2.weight(.semibold))
                Text("使用 \(botName) 开始预览对话").font(.subheadline).foregroundStyle(palette.secondary)
            }
            .frame(maxWidth: .infinity).padding(.top, 90)
        } else if let message = messagesByID[id] {
            if message.author == .user {
                HStack {
                    Spacer(minLength: 54)
                    ChatInlineText(text: AttributedString(message.text), style: .userBubble)
                        .padding(.horizontal, 15).padding(.vertical, 10)
                        .background(palette.card, in: .rect(cornerRadius: 22))
                        .foregroundStyle(palette.ink).textSelection(.enabled)
                }
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    ChatInlineText(text: AttributedString(message.text), style: .body).foregroundStyle(palette.ink)
                        .frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
                    Button { UIPasteboard.general.string = message.text } label: {
                        Image(systemName: "doc.on.doc").font(.caption).foregroundStyle(palette.secondary)
                    }
                    .buttonStyle(.plain).accessibilityLabel("复制回复")
                }
            }
        }
    }
}
