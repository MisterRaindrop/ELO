import SwiftUI
import MoshiCore

/// Cache only descriptors. Callback closures and the current store stay live.
/// Composer keystrokes, sheet changes and keyboard insets reuse the same buffer.
@MainActor private final class SessionRowCache {
    struct Key: Equatable {
        let model: ObjectIdentifier
        var revision: Int
        let connected, working, unavailable, truncated, hasOlder, loading: Bool
        let historyError, error: String?
        let claude: Bool
        let expanded: Set<String>
        let banner: [String]
    }
    var key: Key?
    var items: [ChatFeedRowItem] = []
}

struct SessionChatFeed: View {
    let sessionID: String
    let model: AgentSessionModel
    let scrollHUD: ChatScrollHUDState
    let scrollCommand: ChatFeedScrollCommand?
    let visible: Bool
    let simulator: SessionSimulatorController?
    let agentDisplayName: String
    let modelName: String
    let interrupt: (() -> Void)?
    let returnToTerminal: () -> Void
    let dismissKeyboard: () -> Void
    let openFile: (String) -> Void
    let openAttachment: (ParsedUserAttachment) -> Void
    let openCitation: (FileCitation) -> Void
    let attachInlineDiffReview: (ComposerContextAttachment) -> Void
    let applyQuickDiffPrompt: (String) -> Void
    let cite: (AgentTranscriptEntry, String) -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var cache = SessionRowCache()
    @State private var expandedUserEntryIDs: Set<String> = []
    private var claude: Bool { store.claudeStyle }
    private var isConnectedTranscript: Bool { !model.transcriptUnavailable && !model.transcriptIdentity.isEmpty }

    private var feedRows: [ChatFeedRowItem] {
        let key = SessionRowCache.Key(
            model: ObjectIdentifier(model), revision: model.transcriptEntriesRevision,
            connected: isConnectedTranscript, working: model.transcriptState == "working",
            unavailable: model.transcriptUnavailable, truncated: model.transcriptTruncated,
            hasOlder: model.hasOlder, loading: model.loadingOlder, historyError: model.historyError,
            error: model.error, claude: claude, expanded: expandedUserEntryIDs,
            banner: claude ? [agentDisplayName, modelName, store.session(sessionID)?.directory ?? ""] : []
        )
        if cache.key == key { return cache.items }
        var items: [ChatFeedRowItem] = []
        if !isConnectedTranscript, model.cachedBlocks.isEmpty, let error = model.error {
            items.append(ChatFeedRowItem(id: "sessionChat.unavailable", contentSignature: error.hashValue))
        } else {
            var first = 0
            var previousKey = key
            previousKey.revision -= 1
            if let start = model.appendedBlockStart, previousKey == cache.key {
                // Keep the unchanged prefix, dropping only transient footer rows.
                first = start
                let headers = (claude ? 1 : 0) + (key.hasOlder || key.truncated ? 1 : 0)
                items = Array(cache.items.prefix(headers + start))
            } else {
                if claude {
                    var hasher = Hasher()
                    hasher.combine(agentDisplayName)
                    hasher.combine(modelName)
                    hasher.combine(store.session(sessionID)?.directory ?? "")
                    items.append(ChatFeedRowItem(id: "sessionChat.claudeBanner", contentSignature: hasher.finalize(), anchorsViewport: false))
                }
                if model.hasOlder {
                    var hasher = Hasher()
                    hasher.combine(key.loading)
                    hasher.combine(key.historyError)
                    hasher.combine(key.unavailable)
                    items.append(ChatFeedRowItem(id: "sessionChat.history", contentSignature: hasher.finalize(), anchorsViewport: false))
                } else if model.transcriptTruncated {
                    items.append(ChatFeedRowItem(id: "sessionChat.truncated", contentSignature: 1))
                }
            }
            let allBlocks = model.cachedBlocks
            items.reserveCapacity(items.count + allBlocks.count - first + 2)
            let signatures = model.cachedBlockSignatures
            let isWorking = model.transcriptState == "working"
            for index in first..<allBlocks.count {
                let block = allBlocks[index]
                var hasher = Hasher()
                hasher.combine(signatures[index])
                hasher.combine(claude)
                switch block {
                case .entry(let entry):
                    let expanded = entry.kind == "user" && expandedUserEntryIDs.contains(entry.id)
                    hasher.combine(expanded)
                    let isAssistantProse = !claude && entry.kind == "assistant"
                    items.append(ChatFeedRowItem(
                        id: block.id,
                        contentSignature: hasher.finalize(),
                        proseText: isAssistantProse ? entry.text : nil,
                        copyText: entry.kind == "assistant" ? entry.text : nil,
                        prefetchText: entry.kind == "assistant" ? entry.text : nil,
                        expanded: expanded,
                        stableHeight: !claude && entry.kind != "assistant"
                    ))
                case .tools:
                    hasher.combine("tools")
                    hasher.combine(isWorking)
                    items.append(ChatFeedRowItem(id: block.id, contentSignature: hasher.finalize()))
                case .plan:
                    hasher.combine("plan")
                    items.append(ChatFeedRowItem(id: block.id, contentSignature: hasher.finalize(), stableHeight: !claude))
                }
            }
            if isConnectedTranscript, isWorking {
                items.append(ChatFeedRowItem(id: "sessionChat.working", contentSignature: claude ? 2 : 1))
            }
            if let error = model.error {
                var hasher = Hasher()
                hasher.combine(error)
                hasher.combine(model.transcriptUnavailable)
                items.append(ChatFeedRowItem(id: "sessionChat.error", contentSignature: hasher.finalize()))
            }
        }
        cache.key = key
        cache.items = items
        return items
    }

    var body: some View {
        let prepared = feedRows
        return OpenURLForwardingView { openURL in
            ChatFeedCollectionView(
                items: prepared,
                dark: claude ? palette.terminalDark : palette.dark,
                spacing: claude ? 8 : 14,
                horizontalInset: claude ? 12 : 14,
                verticalInset: 8,
                bottomExtraInset: 36,
                leadingMargin: simulator?.stashedSide == .left ? 24 : 0,
                trailingMargin: simulator?.stashedSide == .right ? 24 : 0,
                startAtBottom: true,
                accessibilityID: "sessionChat.messages",
                scrollCommand: scrollCommand,
                onVisibleIDsChanged: { visibleIDs in
                    scrollHUD.updateVisibleBlockIDs(
                        visibleIDs,
                        anchorIndexByID: model.cachedAnchorIndexByID,
                        insertionByBlockID: model.cachedAnchorInsertionIndexByBlockID
                    )
                },
                onAtBottomChanged: { measuredBottom in
                    scrollHUD.updateAtBottom(measuredBottom)
                    if scrollHUD.userScrolling { model.readingHistory = !scrollHUD.following }
                },
                onUserScrollingChanged: { isScrolling in
                    scrollHUD.updateScrollPhase(isScrolling: isScrolling)
                },
                followsBottom: { visible && scrollHUD.following },
                onApproachTop: {
                    guard visible, model.historyError == nil else { return }
                    requestHistory()
                },
                onViewportChange: { model.viewport = $0 },
                remapAnchor: { oldID in
                    // Prepending a tool can change the ID of the leading run.
                    guard oldID.hasPrefix("tools-"),
                          let index = model.cachedBlockIndexByID[String(oldID.dropFirst(6))] else { return nil }
                    return model.cachedBlocks[index].id
                },
                onTapBackground: dismissKeyboard,
                onOpenURL: { url in openURL(url) },
                onOpenFile: { path in openFile(path) },
                onCopyText: { text in UIPasteboard.general.string = text },
                onSpeakText: { text in VoiceSummarySpeaker.shared.speakSummary(of: text) }
            ) { rowID in
                sessionRowView(rowID: rowID)
                    .environment(store)
                    .environment(\.moshiPalette, palette)
                    .environment(\.openURL, openURL)
                    .tint(palette.link)
            }
        }
    }

    private func requestHistory() {
        guard model.hasOlder, !model.loadingOlder, !model.transcriptUnavailable else { return }
        scrollHUD.following = false
        model.requestOlder()
    }

    @ViewBuilder private func sessionRowView(rowID: String) -> some View {
        switch rowID {
        case "sessionChat.unavailable":
            if let error = model.error { unavailableCard(error: error) }
        case "sessionChat.claudeBanner":
            ClaudeTUIBanner(agent: agentDisplayName, model: modelName,
                            directory: store.session(sessionID)?.directory ?? "")
        case "sessionChat.history":
            Button(action: requestHistory) {
                HStack {
                    if model.loadingOlder { ProgressView().controlSize(.small) }
                    Text(model.loadingOlder ? "正在加载历史记录" : model.historyError == nil ? "加载更早消息" : "加载失败，点此重试")
                }.font(.caption).frame(maxWidth: .infinity, minHeight: 36)
            }
            .disabled(model.loadingOlder || model.transcriptUnavailable)
            .accessibilityIdentifier("sessionChat.history")
        case "sessionChat.truncated":
            Text("显示最近的 2,000 条记录，完整记录保存在主机。").font(.caption).foregroundStyle(palette.secondary)
        case "sessionChat.working":
            if claude { ClaudeTUIWorkingLine(interrupt: interrupt) } else { AgentWorkingRow(interrupt: interrupt) }
        case "sessionChat.error":
            if let error = model.error {
                if model.transcriptUnavailable { unavailableCard(error: error) }
                else { ErrorText(text: error) }
            }
        default:
            if let index = model.cachedBlockIndexByID[rowID], model.cachedBlocks.indices.contains(index) {
                blockView(model.cachedBlocks[index])
            }
        }
    }

    private func unavailableCard(error: String) -> some View {
        ContentUnavailableView {
            Label("暂无法加载原生聊天", systemImage: "exclamationmark.bubble")
        } description: {
            Text(error)
        } actions: {
            Button(action: returnToTerminal) {
                Text("切回终端").foregroundStyle(palette.onAccent)
            }
            .buttonStyle(.borderedProminent)
            .tint(palette.accent)
            .accessibilityIdentifier("sessionChat.unavailable.terminal")
            Button("重试") { model.refresh += 1 }
                .buttonStyle(.bordered)
                .tint(palette.ink)
                .accessibilityIdentifier("sessionChat.unavailable.retry")
        }
        .background(claude ? TUIColors(palette).user : palette.card, in: .rect(cornerRadius: 16))
    }

    @ViewBuilder private func blockView(_ block: ChatBlock) -> some View {
        if case .tools(let entries) = block {
            CollapsibleToolGroupCard(
                entries: entries,
                summary: model.toolGroupSummary(for: block.id),
                working: model.transcriptState == "working",
                openFile: openFile,
                onAttachReview: attachInlineDiffReview,
                onQuickPrompt: applyQuickDiffPrompt
            )
        } else if claude {
            ClaudeTUIBlock(
                block: block, working: model.transcriptState == "working",
                hostID: store.session(sessionID)?.hostID, onOpenAttachment: openAttachment,
                onOpenFile: openFile, onOpenCitation: openCitation
            )
        } else if case .entry(let entry) = block {
            row(entry)
        } else if case .plan(_, let plan) = block {
            PlanCard(plan: plan)
        }
    }

    @ViewBuilder private func row(_ entry: AgentTranscriptEntry) -> some View {
        if entry.kind == "user" {
            let expanded = expandedUserEntryIDs.contains(entry.id)
            SessionUserBubbleView(
                text: entry.text,
                hostID: store.session(sessionID)?.hostID,
                expanded: expanded,
                onOpenAttachment: openAttachment,
                onToggleExpand: {
                    withAnimation(.snappy(duration: 0.2)) {
                        if expanded {
                            expandedUserEntryIDs.remove(entry.id)
                        } else {
                            expandedUserEntryIDs.insert(entry.id)
                        }
                    }
                }
            )
            .contextMenu {
                Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = entry.text }
                Button("引用回复", systemImage: "quote.opening") {
                    MoshiHaptics.play(.selection)
                    cite(entry, "你")
                }
            }
        } else if entry.kind == "assistant" {
            ChatMarkdownView(
                source: entry.text,
                onOpenFile: openFile,
                onOpenCitation: openCitation
            )
            .contextMenu {
                Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = entry.text }
                Button("引用回复", systemImage: "quote.opening") {
                    MoshiHaptics.play(.selection)
                    cite(entry, agentDisplayName)
                }
                Button("语音朗读摘要", systemImage: "speaker.wave.2") {
                    VoiceSummarySpeaker.shared.speakSummary(of: entry.text)
                }
            }
        } else { Text(entry.text).font(.caption).foregroundStyle(palette.secondary).textSelection(.enabled) }
    }
}

/// Captures the effective `\.openURL` environment (including `.chatLinkPreviews` overrides)
/// so UIKit-hosted cells dispatch URLs through the exact same handler as SwiftUI `Text`.
struct OpenURLForwardingView<Content: View>: View {
    @Environment(\.openURL) private var openURL
    @ViewBuilder let content: (OpenURLAction) -> Content
    var body: some View { content(openURL) }
}

/// Isolated floating scroll HUD so scrolling never invalidates `SessionChatView.body`.
struct SessionChatJumpOverlay: View {
    let scrollHUD: ChatScrollHUDState
    let model: AgentSessionModel
    let onScrollToTarget: (String) -> Void
    let onScrollToBottom: () -> Void
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        let anchors = model.cachedJumpAnchors
        let anchorState = scrollHUD.anchorState(anchorCount: anchors.count)
        VStack(spacing: 8) {
            if anchors.count >= 2 {
                VStack(spacing: 0) {
                    Button {
                        handleStep(direction: -1, anchors: anchors)
                    } label: {
                        Image(systemName: "chevron.up")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(anchorState.canStepUp ? palette.ink : palette.faint)
                            .frame(width: 34, height: 30)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!anchorState.canStepUp)
                    .accessibilityLabel("上一条提问")

                    Divider().frame(width: 20).overlay(palette.line)

                    Button {
                        handleStep(direction: 1, anchors: anchors)
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(anchorState.canStepDown ? palette.ink : palette.faint)
                            .frame(width: 34, height: 30)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!anchorState.canStepDown)
                    .accessibilityLabel("下一条提问")
                }
                .background(palette.card.opacity(0.95), in: Capsule())
                .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.75))
            }
            if !scrollHUD.atBottom {
                Button {
                    scrollHUD.resetForScrollToBottom()
                    onScrollToBottom()
                } label: {
                    Image(systemName: "arrow.down").font(.subheadline.weight(.semibold)).padding(11)
                        .background(palette.card, in: Circle()).overlay(Circle().strokeBorder(palette.line))
                }.accessibilityLabel("回到最新消息")
            }
        }
        .padding()
    }

    private func handleStep(direction: Int, anchors: [ChatJumpAnchor]) {
        switch scrollHUD.step(direction: direction, anchors: anchors) {
        case .scrollToAnchor(_, let entryID):
            Haptics.select()
            onScrollToTarget(entryID)
        case .scrollToBottom:
            Haptics.select()
            onScrollToBottom()
        case .none:
            break
        }
    }
}
