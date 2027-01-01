import SwiftUI
import MoshiCore

/// Cache only descriptors. Callback closures and the current store stay live.
/// Composer keystrokes, sheet changes and keyboard insets reuse the same buffer.
@MainActor private final class SessionRowCache {
    struct Key: Equatable {
        let model: ObjectIdentifier
        var revision: Int
        let connected, working, waiting, visible, unavailable, truncated, hasOlder, loading: Bool
        let turn: ChatActiveTurnModel?
        let lastTurn: ChatTurnResultModel?
        let lastAssistantID, settledAssistantID: String?
        let canProceed, sending, checkpoints: Bool
        let language: ResolvedAppLanguage
        let cwd: String?
        let disclosures: ObjectIdentifier
        let historyError, error: String?
        let claude, historyWindow, canInterrupt: Bool
        let expanded: Set<String>
        let banner: [String]
    }
    var key: Key?
    var window = ChatFeedWindow()
    var tail: ChatProcessRow?
    var tailIndex: Int?
    var blockCount = 0
    var headerCount = 0
}

struct SessionChatFeed: View {
    let sessionID: String
    let model: AgentSessionModel
    let disclosures: ChatDisclosureStore
    let cwd: String?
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
    let openToolFile: (ChatToolFileTarget) -> Void
    let openAttachment: (ParsedUserAttachment) -> Void
    let openCitation: (FileCitation) -> Void
    let attachInlineDiffReview: (ComposerContextAttachment) -> Void
    let applyQuickDiffPrompt: (String) -> Void
    let canProceed: Bool
    let onProceed: (ChatArtifactModel) async throws -> Void
    let onCheckpoints: (() -> Void)?
    let cite: (AgentTranscriptEntry, String) -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var cache = SessionRowCache()
    @State private var expandedUserEntryIDs: Set<String> = []
    private var claude: Bool { store.claudeStyle }
    private var isConnectedTranscript: Bool { !model.transcriptUnavailable && !model.transcriptIdentity.isEmpty }

    private var feedRows: ChatFeedWindow {
        let key = SessionRowCache.Key(
            model: ObjectIdentifier(model), revision: model.visibleEntriesRevision,
            connected: isConnectedTranscript, working: model.effectiveWorking, waiting: model.effectiveWaiting, visible: visible,
            unavailable: model.transcriptUnavailable, truncated: model.transcriptTruncated,
            hasOlder: model.hasOlder, loading: model.loadingOlder,
            turn: model.activeTurn, lastTurn: model.lastTurn,
            lastAssistantID: model.lastAssistantID, settledAssistantID: model.settledAssistantID,
            canProceed: canProceed, sending: model.sending, checkpoints: onCheckpoints != nil,
            language: lang, cwd: cwd, disclosures: ObjectIdentifier(disclosures),
            historyError: model.historyError,
            error: model.error, claude: claude, historyWindow: model.showingHistoryWindow,
            canInterrupt: interrupt != nil, expanded: expandedUserEntryIDs,
            banner: claude ? [agentDisplayName, modelName, store.session(sessionID)?.directory ?? ""] : []
        )
        if cache.key == key { return cache.window }
        let tail = key.connected && !key.claude ? model.tailProcess(cwd: cwd) : nil
        let tailIndex = model.tailProcessIndex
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
            if key.claude && key.connected && key.working && !key.historyWindow {
                var hash = Hasher()
                hash.combine(key.canInterrupt)
                hash.combine(key.turn?.id)
                footers.append(.init(id: "sessionChat.working", contentSignature: hash.finalize()))
            } else if let tail, tail.placeholder {
                var hash = Hasher()
                hash.combine(tail)
                hash.combine(key.language)
                hash.combine(key.visible)
                footers.append(.init(id: tail.id, contentSignature: hash.finalize()))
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
           old.cwd == key.cwd, old.language == key.language, old.disclosures == key.disclosures, old.checkpoints == key.checkpoints,
           old.connected == key.connected, old.hasOlder == key.hasOlder, old.truncated == key.truncated,
           key.connected, old.revision == key.revision ||
                (old.revision + 1 == key.revision && model.appendedBlockStart == cache.blockCount) {
            keep = start + cache.blockCount
            edits.formUnion(headers.indices)
            if old.revision != key.revision {
                for i in model.changedBlockIndices { edits.insert(start + i) }
            }
            if old.lastAssistantID != key.lastAssistantID || old.settledAssistantID != key.settledAssistantID {
                for id in [old.lastAssistantID, key.lastAssistantID].compactMap({ $0 }) {
                    if let i = model.cachedBlockIndexByID[id], i < cache.blockCount { edits.insert(start + i) }
                }
            }
            if old.canProceed != key.canProceed || old.sending != key.sending {
                for i in model.artifactIndices { edits.insert(start + i) }
            }
            if let prior = cache.tailIndex { edits.insert(start + prior) }
            if let tailIndex { edits.insert(start + tailIndex) }
            for id in old.expanded.symmetricDifference(key.expanded) {
                if let i = model.cachedBlockIndexByID[id] { edits.insert(start + i) }
            }
        }
        var overlap: ChatTranscriptPresentation.Overlap?
        if keep == nil, let old = cache.key, old.model == key.model, !old.historyWindow, !key.historyWindow,
           old.claude == key.claude, old.expanded == key.expanded, old.working == key.working,
           old.disclosures == key.disclosures, old.checkpoints == key.checkpoints, old.cwd == key.cwd, old.language == key.language,
           old.settledAssistantID == key.settledAssistantID, old.canProceed == key.canProceed, old.sending == key.sending,
           old.turn == key.turn, old.lastTurn == key.lastTurn, old.waiting == key.waiting, old.visible == key.visible,
           old.revision + 1 == key.revision, let shared = model.blockOverlap,
           shared.oldStart + shared.count <= cache.blockCount, shared.newStart + shared.count <= blocks.count {
            // A prepend can move a user bubble out of the first position.
            // Also reconfigure a formerly active process when prose arrives.
            let skipFirst = (shared.oldStart == 0) != (shared.newStart == 0) ? 1 : 0
            var count = shared.count - skipFirst
            if let prior = cache.tailIndex, prior >= shared.oldStart, prior < shared.oldStart + shared.count,
               prior - shared.oldStart + shared.newStart != tailIndex {
                count = prior - shared.oldStart - skipFirst
            }
            if count > 0 {
                overlap = .init(oldStart: cache.headerCount + shared.oldStart + skipFirst,
                                newStart: start + shared.newStart + skipFirst, count: count)
            }
        }
        cache.window.update(keeping: keep, edits: edits, count: end + footers.count, overlap: overlap) { index in
            if index < start { return headers[index] }
            if index >= end { return footers[index - end] }
            let block = blocks[index - start]
            var hash = Hasher()
            hash.combine(signatures[index - start])
            hash.combine(key.claude)
            hash.combine(key.language)
            hash.combine(key.disclosures)
            switch block {
            case .entry(let entry):
                let expanded = entry.kind == "user" && key.expanded.contains(entry.id)
                hash.combine(expanded)
                if entry.kind == "user" { hash.combine(index == start); hash.combine(key.checkpoints) }
                let text = entry.kind == "assistant" ? entry.text : nil
                let footer = !key.claude && text != nil && (key.settledAssistantID == entry.id || model.completedTurnEnds.contains(entry.id))
                hash.combine(footer)
                return .init(id: block.id, contentSignature: hash.finalize(),
                             proseText: key.claude ? nil : text,
                             accessory: footer ? .turnEnd(id: entry.id, at: entry.at, language: lang) : nil,
                             copyText: text, prefetchText: text,
                             expanded: expanded, stableHeight: !key.claude && entry.kind == "user")
            case .process:
                hash.combine("process")
                hash.combine(key.cwd)
                if index - start == tailIndex {
                    hash.combine(key.visible)
                    hash.combine(key.working)
                    hash.combine(key.waiting)
                    hash.combine(key.turn)
                    hash.combine(key.lastTurn)
                }
                return .init(id: block.id, contentSignature: hash.finalize())
            case .artifact:
                hash.combine(key.canProceed)
                hash.combine(key.sending)
                return .init(id: block.id, contentSignature: hash.finalize())
            }
        }
        cache.key = key
        cache.tail = tail
        cache.tailIndex = tailIndex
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
                spacing: claude ? 8 : 10,
                horizontalInset: claude ? 12 : 16,
                verticalInset: claude ? 8 : 22,
                bottomExtraInset: claude ? 36 : 6,
                leadingMargin: simulator?.stashedSide == .left ? 24 : (claude ? 0 : 6),
                trailingMargin: simulator?.stashedSide == .right ? 24 : 0,
                startAtBottom: true,
                latestTurnAnchorID: claude || model.showingHistoryWindow ? nil : model.chatTurns.last?.anchorRowKey,
                enableLatestTurnReserve: !claude && !model.showingHistoryWindow,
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
                onRowResize: { atBottom in
                    guard !model.showingHistoryWindow else { return }
                    scrollHUD.didResizeDisclosure(atBottom: atBottom)
                    model.readingHistory = !scrollHUD.following
                },
                remapAnchor: { oldID in
                    // A partial process can acquire its user anchor on prepend.
                    guard oldID.hasPrefix("process:"),
                          let index = model.cachedBlockIndexByID[String(oldID.dropFirst("process:".count))] else { return nil }
                    return model.cachedBlocks[index].id
                },
                onReadingRowChanged: claude ? nil : { scrollHUD.readingRowID = $0 },
                onQuoteMessage: { id in
                    guard let index = model.cachedBlockIndexByID[id],
                          case .entry(let entry) = model.cachedBlocks[index] else { return }
                    cite(entry, agentDisplayName)
                },
                onTapBackground: dismissKeyboard,
                onOpenURL: { url in openURL(url) },
                onOpenFile: { path in openFile(path) },
                onCopyText: { text in UIPasteboard.general.string = text },
                onSpeakText: { text in VoiceSummarySpeaker.shared.speakSummary(of: text) }
            ) { rowID in
                sessionRowView(rowID: rowID)
                    .environment(store)
                    .environment(\.eloLanguage, lang)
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
            if claude { ClaudeTUIWorkingLine(interrupt: interrupt) }
        case "sessionChat.error":
            if let error = model.error {
                if model.transcriptUnavailable { unavailableCard(error: error) }
                else { ErrorText(text: error) }
            }
        default:
            if let tail = cache.tail, tail.id == rowID {
                process(tail)
            } else if let index = model.cachedBlockIndexByID[rowID], model.cachedBlocks.indices.contains(index) {
                blockView(model.cachedBlocks[index], first: index == 0)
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

    private func process(_ row: ChatProcessRow) -> some View {
        ChatProcessRowView(row: row, disclosures: disclosures, cwd: cwd, visible: visible,
                           onOpenFile: openToolFile, onAttachReview: attachInlineDiffReview,
                           onQuickPrompt: applyQuickDiffPrompt)
    }

    @ViewBuilder private func blockView(_ block: ChatBlock, first: Bool) -> some View {
        if claude {
            ClaudeTUIBlock(
                block: block, disclosures: disclosures, working: model.effectiveWorking,
                hostID: store.session(sessionID)?.hostID, onOpenAttachment: openAttachment,
                onOpenFile: openFile, onOpenCitation: openCitation
            )
        } else {
            switch block {
            case .entry(let entry):
                row(entry)
                    .padding(.top, entry.kind == "user" ? (first ? 8 : 22) : 0)
                    .padding(.bottom, entry.kind == "user" ? 8 : 0)
            case .process(let row):
                process(row)
            case .artifact(_, _, let artifact):
                ChatArtifactCardView(artifact: artifact, canProceed: canProceed, busy: model.sending,
                                     submissions: model.artifactSubmissions, onOpenFile: openFile, onProceed: onProceed)
            }
        }
    }

    @ViewBuilder private func row(_ entry: AgentTranscriptEntry) -> some View {
        if entry.kind == "user" {
            let expanded = expandedUserEntryIDs.contains(entry.id)
            VStack(alignment: .trailing, spacing: 0) {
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
                    if let onCheckpoints {
                        Button(lang.t("Checkpoints and rewind", zh: "快照与回滚"),
                               systemImage: "clock.arrow.circlepath", action: onCheckpoints)
                    }
                }
                ChatMessageActionsView(event: ChatRowEvent(entry), onQuote: { cite(entry, "你") }, onRewind: onCheckpoints)
            }
        } else if entry.kind == "assistant" {
            VStack(alignment: .leading, spacing: 6) {
                ChatMarkdownView(
                    source: entry.text,
                    style: .body,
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
                if model.isTurnEnd(entry.id) {
                    ChatMessageActionsView(event: ChatRowEvent(entry), onQuote: { cite(entry, agentDisplayName) },
                                           onSpeak: { VoiceSummarySpeaker.shared.speakSummary(of: entry.text) })
                }
            }
        } else if entry.kind == "result" {
            ChatOrphanResultRowView(event: ChatRowEvent(entry), disclosures: disclosures)
        } else if entry.kind == "notice", entry.text.hasPrefix("上下文已压缩") {
            HStack(spacing: 9) {
                Rectangle().fill(palette.subtleLine).frame(height: 0.5)
                Text(entry.text).font(.caption).foregroundStyle(palette.secondary)
                    .multilineTextAlignment(.center).layoutPriority(1).textSelection(.enabled)
                Rectangle().fill(palette.subtleLine).frame(height: 0.5)
            }
        } else {
            ChatNoticeRowView(event: ChatRowEvent(entry))
        }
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

    private var current: Int {
        guard !scrollHUD.atBottom, let id = scrollHUD.readingRowID else { return model.chatTurns.count - 1 }
        return model.cachedAnchorIndexByID[id] ?? max(0, (model.cachedAnchorInsertionIndexByBlockID[id] ?? 1) - 1)
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            ChatTurnRailView(turns: model.chatTurns, currentTurnIndex: current) { turn in
                scrollHUD.following = false
                onScrollToTarget(turn.anchorRowKey)
            }
            if !scrollHUD.atBottom || !scrollHUD.following || model.showingHistoryWindow {
                ChatJumpToLatestPill {
                    scrollHUD.resetForScrollToBottom()
                    onScrollToBottom()
                }.accessibilityIdentifier("sessionChat.latest")
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
    }
}

struct ClaudeSessionChatJumpOverlay: View {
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
