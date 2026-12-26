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
        let claude, historyWindow: Bool
        let expanded: Set<String>
        let banner: [String]
    }
    var key: Key?
    var window = ChatFeedWindow()
    var blockCount = 0
    var headerCount = 0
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

    private var feedRows: ChatFeedWindow {
        let key = SessionRowCache.Key(
            model: ObjectIdentifier(model), revision: model.visibleEntriesRevision,
            connected: isConnectedTranscript, working: model.transcriptState == "working",
            unavailable: model.transcriptUnavailable, truncated: model.transcriptTruncated,
            hasOlder: model.hasOlder, loading: model.loadingOlder, historyError: model.historyError,
            error: model.error, claude: claude, historyWindow: model.showingHistoryWindow, expanded: expandedUserEntryIDs,
            banner: claude ? [agentDisplayName, modelName, store.session(sessionID)?.directory ?? ""] : []
        )
        if cache.key == key { return cache.window }
        var headers: [ChatFeedRowItem] = []
        var footers: [ChatFeedRowItem] = []
        let blocks = model.cachedBlocks
        let signatures = model.cachedBlockSignatures
        if !key.connected, blocks.isEmpty, let error = key.error {
            headers.append(.init(id: "sessionChat.unavailable", contentSignature: error.hashValue))
        } else {
            if key.claude {
                headers.append(.init(id: "sessionChat.claudeBanner", contentSignature: key.banner.hashValue, anchorsViewport: false))
            }
            if key.hasOlder {
                var hash = Hasher()
                hash.combine(key.loading)
                hash.combine(key.historyError)
                hash.combine(key.unavailable)
                headers.append(.init(id: "sessionChat.history", contentSignature: hash.finalize(), anchorsViewport: false))
            } else if key.truncated {
                headers.append(.init(id: "sessionChat.truncated", contentSignature: 1))
            }
            if key.connected && key.working && !key.historyWindow {
                footers.append(.init(id: "sessionChat.working", contentSignature: key.claude ? 2 : 1))
            }
            if let error = key.error {
                var hash = Hasher()
                hash.combine(error)
                hash.combine(key.unavailable)
                footers.append(.init(id: "sessionChat.error", contentSignature: hash.finalize()))
            }
        }
        let start = headers.count
        let end = start + blocks.count
        var keep: Int?
        var edits = Set<Int>()
        if let old = cache.key, old.model == key.model, old.claude == key.claude, old.historyWindow == key.historyWindow,
           old.connected == key.connected, old.hasOlder == key.hasOlder, old.truncated == key.truncated,
           key.connected, old.revision == key.revision ||
                (old.revision + 1 == key.revision && model.appendedBlockStart == cache.blockCount) {
            keep = start + cache.blockCount
            edits.formUnion(headers.indices)
            if old.revision != key.revision {
                for i in model.changedBlockIndices { edits.insert(start + i) }
            }
            if old.working != key.working {
                for i in model.toolBlockIndices { edits.insert(start + i) }
            }
            for id in old.expanded.symmetricDifference(key.expanded) {
                if let i = model.cachedBlockIndexByID[id] { edits.insert(start + i) }
            }
        }
        var overlap: ChatTranscriptPresentation.Overlap?
        if keep == nil, let old = cache.key, old.model == key.model, !old.historyWindow, !key.historyWindow,
           old.claude == key.claude, old.expanded == key.expanded, old.working == key.working,
           old.revision + 1 == key.revision, let shared = model.blockOverlap,
           shared.oldStart + shared.count <= cache.blockCount, shared.newStart + shared.count <= blocks.count {
            overlap = .init(oldStart: cache.headerCount + shared.oldStart,
                            newStart: start + shared.newStart, count: shared.count)
        }
        cache.window.update(keeping: keep, edits: edits, count: end + footers.count, overlap: overlap) { index in
            if index < start { return headers[index] }
            if index >= end { return footers[index - end] }
            let block = blocks[index - start]
            var hash = Hasher()
            hash.combine(signatures[index - start])
            hash.combine(key.claude)
            switch block {
            case .entry(let entry):
                let expanded = entry.kind == "user" && key.expanded.contains(entry.id)
                hash.combine(expanded)
                let text = entry.kind == "assistant" ? entry.text : nil
                return .init(id: block.id, contentSignature: hash.finalize(),
                             proseText: key.claude ? nil : text, copyText: text, prefetchText: text,
                             expanded: expanded, stableHeight: !key.claude && text == nil)
            case .tools:
                hash.combine("tools")
                hash.combine(key.working)
                return .init(id: block.id, contentSignature: hash.finalize())
            case .plan:
                hash.combine("plan")
                return .init(id: block.id, contentSignature: hash.finalize(), stableHeight: !key.claude)
            }
        }
        cache.key = key
        cache.blockCount = blocks.count
        cache.headerCount = start
        return cache.window
    }

    var body: some View {
        let prepared = feedRows
        return OpenURLForwardingView { openURL in
            ChatFeedCollectionView(
                window: prepared,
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
                followsBottom: { visible && scrollHUD.following && !model.showingHistoryWindow },
                onApproachTop: {
                    guard visible, !model.showingHistoryWindow, model.historyError == nil else { return }
                    requestHistory()
                },
                onViewportChange: { viewport in
                    model.viewport = .init(width: viewport.width, dark: viewport.dark, category: viewport.category,
                                           mode: claude ? .markdownOnly : .nativeProseLayout)
                },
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
        guard model.hasOlder, !model.loadingOlder, !model.searchingHistory, !model.transcriptUnavailable else { return }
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
            if !scrollHUD.atBottom || model.showingHistoryWindow {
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
