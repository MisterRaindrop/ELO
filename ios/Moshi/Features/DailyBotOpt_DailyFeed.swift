import MoshiCore
import SwiftUI

@Observable @MainActor final class DailyChatPageLoading {
    var fetching = false
    var paging = false
}

/// The surrounding toolbar, voice controller and composer can change independently of
/// these inputs. Row changes are observed directly on the per-conversation cache.
struct DailyChatMessageList: View {
    struct Configuration: Equatable {
        let chatID: String?
        let hasPage: Bool
        let hasEarlier: Bool
        let fetchError: String?
        let provider: String
        let modelTitle: String
        let recoveryTurn: String?
        let reason: String?
        let prompt: DailyChatPrompt?
        let acting: Bool
        let command: ChatFeedScrollCommand?
    }

    let configuration: Configuration
    let cache: DailyChatPresentationCache
    let scrollHUD: DailyChatScrollHUDState
    let loading: DailyChatPageLoading
    let onEarlier: () -> Void
    let onRetry: () -> Void
    let onRead: () -> Void
    let onPickModel: () -> Void
    let onSelectPrompt: (String) -> Void
    let onRecover: (String, String, String) -> Void
    let onAnswer: (String, String, JSONValue) -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.openURL) private var openURL

    var body: some View {
        let config = configuration
        ChatFeedCollectionView(
            items: items, dark: palette.dark, spacing: 13, horizontalInset: 14, verticalInset: 14,
            leadingMargin: 0, trailingMargin: 0, startAtBottom: config.chatID != nil,
            centersShortContent: config.chatID == nil && cache.rows.isEmpty && config.fetchError == nil,
            accessibilityID: "dailyChat.messages", scrollCommand: config.command, onVisibleIDsChanged: nil,
            onAtBottomChanged: { bottom in
                let wasBottom = scrollHUD.atBottom
                scrollHUD.updateAtBottom(bottom, paging: loading.paging)
                if bottom && !wasBottom { onRead() }
            },
            onUserScrollingChanged: { scrollHUD.userScrolling = $0 },
            followsBottom: { config.chatID != nil && scrollHUD.following && !loading.paging },
            onTapBackground: nil, onOpenURL: { openURL($0) }, onOpenFile: nil,
            onCopyText: { UIPasteboard.general.string = $0 },
            onSpeakText: { VoiceSummarySpeaker.shared.speakSummary(of: $0) }
        ) { id in
            row(id)
                .environment(\.moshiPalette, palette)
                .environment(\.openURL, openURL)
                .tint(palette.link)
        }
    }

    private var items: [ChatFeedRowItem] {
        let config = configuration
        var items: [ChatFeedRowItem] = []
        items.reserveCapacity(cache.rows.count + 5)
        if config.hasEarlier {
            items.append(.init(id: "dailyChat.earlier", contentSignature: 0))
        }
        if let error = config.fetchError {
            items.append(.init(id: "dailyChat.fetchError", contentSignature: error.hashValue))
        } else if config.chatID != nil, !config.hasPage {
            items.append(.init(id: "dailyChat.loading", contentSignature: 0))
        } else if config.chatID == nil, cache.rows.isEmpty {
            var hash = Hasher()
            hash.combine(config.provider)
            hash.combine(config.modelTitle)
            hash.combine(config.acting)
            items.append(.init(id: "dailyChat.empty", contentSignature: hash.finalize()))
        }
        items.append(contentsOf: cache.rows)
        if let turn = config.recoveryTurn, config.chatID != nil {
            var hash = Hasher()
            hash.combine(turn)
            hash.combine(config.reason)
            hash.combine(config.acting)
            items.append(.init(id: "dailyChat.recovery", contentSignature: hash.finalize()))
        }
        if let prompt = config.prompt {
            var hash = Hasher()
            hash.combine(prompt)
            hash.combine(config.acting)
            items.append(.init(id: prompt.id, contentSignature: hash.finalize()))
        }
        items.append(.init(id: "dailyChat.latest", contentSignature: 0))
        return items
    }

    @ViewBuilder private func row(_ id: String) -> some View {
        let config = configuration
        switch id {
        case "dailyChat.earlier":
            DailyChatEarlierButton(loading: loading, onEarlier: onEarlier)
        case "dailyChat.fetchError":
            if let error = config.fetchError {
                VStack(alignment: .leading, spacing: 6) {
                    ErrorText(text: error)
                    Button("重试", action: onRetry)
                }
            }
        case "dailyChat.loading":
            ProgressView("载入对话…")
        case "dailyChat.empty":
            DailyChatEmptyConversationView(provider: config.provider, modelLabel: config.modelTitle,
                                           onPickModel: onPickModel, onSelectPrompt: onSelectPrompt)
                .frame(maxWidth: .infinity)
                .disabled(config.acting)
        case "dailyChat.recovery":
            if let turn = config.recoveryTurn, let chat = config.chatID {
                DailyChatRecoveryCardV2(reason: config.reason, disabled: config.acting,
                                        onRetry: { onRecover(chat, turn, "retry") },
                                        onDismiss: { onRecover(chat, turn, "dismiss") })
            }
        case "dailyChat.latest":
            Color.clear.frame(height: 1)
        default:
            if let prompt = config.prompt, prompt.id == id, let chat = config.chatID {
                DailyChatPromptCardV2(prompt: prompt, disabled: config.acting) { onAnswer(chat, prompt.id, $0) }
            } else if let block = cache.block(for: id) {
                DailyChatFeedBlockRow(block: block, imagesByEvent: cache.images,
                                      isLastActiveWorkGroup: id == cache.activeBlockID, modelFallback: cache.modelFallback)
            }
        }
    }
}

private struct DailyChatEarlierButton: View {
    let loading: DailyChatPageLoading
    let onEarlier: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Button("加载更早消息", systemImage: "arrow.up", action: onEarlier)
                .disabled(loading.paging || loading.fetching)
            if loading.paging { ProgressView().controlSize(.small) }
        }
    }
}
