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
    let onQuote: (String) -> Void
    let onProceed: (ChatArtifactModel) async throws -> Void
    @Environment(\.eloLanguage) private var lang
    @Environment(\.moshiPalette) private var palette
    @Environment(\.openURL) private var openURL

    var body: some View {
        let config = configuration
        ChatFeedCollectionView(
            items: items, dark: palette.dark, spacing: 10, horizontalInset: 14, verticalInset: 22,
            bottomExtraInset: 6, leadingMargin: 6, trailingMargin: 0, startAtBottom: config.chatID != nil,
            centersShortContent: config.chatID == nil && cache.rows.isEmpty && config.fetchError == nil,
            latestTurnAnchorID: cache.turns.last?.anchorRowKey, enableLatestTurnReserve: config.chatID != nil,
            accessibilityID: "dailyChat.messages", scrollCommand: config.command, onVisibleIDsChanged: nil,
            onAtBottomChanged: { bottom in
                let wasBottom = scrollHUD.atBottom
                scrollHUD.updateAtBottom(bottom, paging: loading.paging)
                if bottom && !wasBottom { onRead() }
            },
            onUserScrollingChanged: { scrollHUD.userScrolling = $0 },
            followsBottom: { config.chatID != nil && scrollHUD.following && !loading.paging },
            onRowResize: { scrollHUD.didResizeDisclosure(atBottom: $0) },
            remapAnchor: { cache.remapped[$0] },
            onReadingRowChanged: { scrollHUD.readingRowID = $0 },
            onQuoteMessage: { id in
                if case .message(let event) = cache.block(for: id) { onQuote(event.text) }
            },
            onTapBackground: nil, onOpenURL: { openURL($0) }, onOpenFile: { openFile($0, nil) },
            onCopyText: { UIPasteboard.general.string = $0 },
            onSpeakText: { VoiceSummarySpeaker.shared.speakSummary(of: $0) }
        ) { id in
            row(id)
                .environment(\.moshiPalette, palette)
                .environment(\.openURL, openURL)
                .environment(\.eloLanguage, lang)
                .tint(palette.link)
        }
    }

    private func openFile(_ path: String, _ line: Int?) {
        if let url = ChatLink.fileURL(path, line: line) { openURL(url) }
    }

    private var items: [ChatFeedRowItem] {
        let config = configuration
        if !config.hasEarlier && config.fetchError == nil && config.hasPage { return cache.rows }
        var items: [ChatFeedRowItem] = []
        items.reserveCapacity(cache.rows.count + 5)
        if config.hasEarlier {
            items.append(.init(id: "dailyChat.earlier", contentSignature: 0, anchorsViewport: false))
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
        default:
            if let block = cache.block(for: id) {
                DailyChatFeedBlockRow(block: block, cache: cache, onQuote: onQuote,
                                      onOpenFile: openFile, onProceed: onProceed)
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
