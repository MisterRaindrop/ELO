import SwiftUI
import MoshiCore

/// A second view of the selected live Agent, not a new Bot or Agent session.
struct SessionChatView: View {
    let sessionID: String
    /// Embedded in the session screen, which owns the header and view mode.
    var embedded = false
    /// Sends Esc to the same tmux pane to stop the current turn; only the
    /// terminal screen that owns the live connection provides it.
    var interrupt: (() -> Void)? = nil
    /// False while the terminal screen keeps this chat mounted behind the
    /// terminal: no focus, no fast catch-up paging.
    var visible = true
    /// Shared with the terminal screen, which also polls it; nil when this
    /// chat is shown on its own and polls for itself.
    var agent: AgentSessionModel? = nil
    var simulator: SessionSimulatorController? = nil
    var embeddedScratch: SessionScratch? = nil
    var attachmentBinding: Binding<[SessionPendingAttachment]>? = nil
    var continuousVoiceToggleSignal: Int = 0
    var handledContinuousVoiceSignal: Binding<Int>? = nil
    var composerHeightChanged: ((CGFloat) -> Void)? = nil
    var initialMessageID: String? = nil
    var externalMessageID: Binding<String?>? = nil
    var onRunProjectScript: ((String) -> Void)? = nil
    var onOpenLaunchedThread: ((String, String?) -> Void)? = nil
    var returnToTerminal: () -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.scenePhase) private var scenePhase
    @State private var ownAgent = AgentSessionModel()
    @State private var ownScratch = SessionScratch()
    private var scratch: SessionScratch { embeddedScratch ?? ownScratch }
    @State private var stopGuard = ComposerStopGuard()
    @State private var scrollHUD = ChatScrollHUDState()
    @State private var scrollCommand: ChatFeedScrollCommand?
    @State private var showAttachments = false
    @State private var attachmentPicker: TerminalAttachmentView.Picker?
    @State private var talkBar = VoiceSettings.shared.preferences.talkBar
    @State private var openedFile: RemoteFilePreview.Request?
    @State private var draftScope: ConversationScope?
    @State private var continuousVoice = ContinuousVoiceController()
    @State private var contextAttachments: [ComposerContextAttachment] = []
    @State private var ownPendingAttachments: [SessionPendingAttachment] = []
    @State private var clipboardOffer: ComposerContextAttachment?
    @State private var dismissedClipboardHash: Int?
    @State private var showSnippetManager = false
    @State private var showModelPopover = false
    @State private var showTimelineSheet = false
    @State private var showCheckpoints = false
    @State private var showHandoffSheet = false
    @State private var showGuestShareSheet = false
    @State private var showProjectScriptsSheet = false
    @ObservedObject private var guestJournal = GuestApprovalJournal.shared
    @StateObject private var guestLinksStore = GuestLinksStore(threadId: "")
    @State private var citationState = CitationComposerState()
    @State private var selectedProjectCommand: String?
    @State private var loadingThreadLinkID: String?
    @State private var openedInitialMessage = false
    @State private var lookupFailed = false
    @State private var lastSpokenEntryID: String?
    @FocusState private var focused: Bool
    private var model: AgentSessionModel { agent ?? ownAgent }
    private var claude: Bool { store.claudeStyle }
    private var transcript: AgentTranscript { model.transcript }
    private var isConnectedTranscript: Bool { !model.transcriptUnavailable && !model.transcriptIdentity.isEmpty }
    private var isWorking: Bool { isConnectedTranscript && (model.effectiveWorking || model.effectiveWaiting) }
    private var isSending: Bool { model.sending || simulator?.isSubmitting == true }

    private var effectiveInterrupt: (() -> Void)? {
        guard isConnectedTranscript, !model.showingCachedPreview,
              let scope = conversationScope, scope.isAgent,
              interrupt != nil || store.capabilities.contains("mobile:session-chat-interrupt") else { return nil }
        let connection = store.connectionGeneration
        let turn = model.activeTurn?.id
        return {
            guard isWorking, !stopGuard.stopGuarded, connection == store.connectionGeneration,
                  scope == conversationScope, turn == model.activeTurn?.id else { return }
            if let interrupt {
                interrupt()
                model.didRequestInterrupt()
                return
            }
            Task {
                guard connection == store.connectionGeneration, scope == conversationScope,
                      turn == model.activeTurn?.id else { return }
                await model.interrupt(store: store, sessionID: sessionID)
            }
        }
    }

    private var isQueueing: Bool {
        isConnectedTranscript && (["working", "waiting", "waiting_permission"].contains(model.transcriptState) || !queued.isEmpty)
    }
    private var conversationScope: ConversationScope? { model.scope(store: store, sessionID: sessionID) }
    private var recoveryScope: ConversationScope? {
        guard isConnectedTranscript, !model.showingCachedPreview, let scope = conversationScope,
              scope.isAgent, draftScope == scope else { return nil }
        return scope
    }
    private var guestApprovalScope: ConversationScope? {
        guard model.error == nil, model.canQueue(store: store) else { return nil }
        return recoveryScope
    }
    private var stashSessionKey: String { conversationScope?.storageKey ?? "unavailable" }

    private var composerDraft: Binding<String> {
        let original = conversationScope
        let target = scratch
        return Binding(get: { target.matches(original) ? target.chatDraft : "" }, set: { value in
            guard let original, original == conversationScope, original == draftScope,
                  target === scratch, target.matches(original), target.chatReady else { return }
            target.chatDraft = value
        })
    }
    private var draft: String {
        get { composerDraft.wrappedValue }
        nonmutating set { composerDraft.wrappedValue = newValue }
    }
    private var pendingAttachments: [SessionPendingAttachment] {
        get { (attachmentBinding ?? $ownPendingAttachments).wrappedValue }
        nonmutating set { (attachmentBinding ?? $ownPendingAttachments).wrappedValue = newValue }
    }

    private var canProceed: Bool {
        isConnectedTranscript && model.transcriptState == "idle" && !model.effectiveWaiting
            && !model.showingHistoryWindow && !model.showingCachedPreview && queued.isEmpty && deliveringID == nil
    }

    private var messageScrollView: some View {
        let scope = conversationScope
        let connection = store.connectionGeneration
        return SessionChatFeed(
            sessionID: sessionID, model: model, disclosures: model.disclosures,
            cwd: store.session(sessionID)?.directory, scrollHUD: scrollHUD, scrollCommand: scrollCommand,
            visible: visible, simulator: simulator, agentDisplayName: agentDisplayName, modelName: modelName,
            interrupt: talkBar ? nil : effectiveInterrupt, returnToTerminal: returnToTerminal, dismissKeyboard: { focused = false },
            openFile: openFile, openToolFile: { target in
                guard let session = store.session(sessionID) else { return }
                focused = false
                openedFile = .init(hostID: session.hostID, path: target.absolutePath,
                                   workingDirectory: session.directory, highlightLine: target.line)
            }, openAttachment: openAttachment,
            openCitation: { citation in
                guard let session = store.session(sessionID) else { return }
                focused = false
                openedFile = .init(hostID: session.hostID, path: citation.path,
                                   workingDirectory: session.directory, highlightLine: citation.startLine)
            },
            attachInlineDiffReview: attachInlineDiffReview, applyQuickDiffPrompt: applyQuickDiffPrompt,
            canProceed: canProceed,
            onProceed: { artifact in
                guard let scope, scope == conversationScope, connection == store.connectionGeneration, canProceed,
                      model.artifactIndices.contains(where: { index in
                          if case .artifact(_, _, let latest) = model.cachedBlocks[index] { return latest == artifact }
                          return false
                      }) else { throw CancellationError() }
                let text = ChatArtifactCardView.proceedMessage(artifact, zh: lang.isChinese)
                guard await model.send(text, store: store, sessionID: sessionID, transcriptIdentity: scope.transcriptIdentity)
                else { throw MacError.invalidResponse }
            },
            onCheckpoints: SessionCheckpointClient.isSupported(store) ? { showCheckpoints = true } : nil,
            cite: { entry, label in
                citationState.add(role: entry.kind, roleLabel: label, text: entry.text)
                focusDraft()
            }
        )
        .id(stashSessionKey)
    }

    @State private var chatHeight: CGFloat = 740

    /// Keep the composer reachable with the keyboard up, in landscape, or
    /// when several large accessibility-size panels share the bottom inset.
    @ViewBuilder private var agentDocks: some View {
        let interaction = claude ? nil : model.displayInteraction(agent: model.transcriptAgent)
        let choice = model.sending ? nil : latestChoicePrompt
        let showPlanAndDiff = !claude && !model.showingCachedPreview && !model.showingHistoryWindow
            && !model.transcriptUnavailable && (!model.planSteps.isEmpty || model.turnDiff != nil)
        if interaction != nil || choice != nil || showPlanAndDiff || !queued.isEmpty || (claude && model.effectiveWaiting) {
            ChatCappedScroll(limit: max(120, min(560, chatHeight - 152)), showsCardShadows: true) {
                VStack(spacing: 8) {
                    let compact = interaction != nil || choice != nil
                    if showPlanAndDiff {
                        if let diff = model.turnDiff {
                            ChatTurnDiffPanelView(turnDiff: diff, compact: compact).equatable()
                        }
                        if !model.planSteps.isEmpty {
                            ChatPlanDockView(plan: model.planSteps, compact: compact)
                        }
                    }
                    if !queued.isEmpty { queuedList }
                    if claude, let approval = model.displayPrompt {
                        ClaudeTUIApprovalBox(
                            approval: approval, deciding: model.deciding, error: model.approvalError,
                            decide: { allow in Task { await model.decide(allow, store: store, sessionID: sessionID) } },
                            selectOption: { id, label in Task { await model.decide(true, option: (id, label), store: store, sessionID: sessionID) } },
                            answerChoice: { ids in Task { await model.answerChoice(ids, store: store, sessionID: sessionID) } },
                            answerQuestions: { answers in Task { await model.answerQuestions(answers, store: store, sessionID: sessionID) } },
                            returnToTerminal: returnToTerminal
                        )
                    } else if claude && model.effectiveWaiting {
                        ClaudeTUIApprovalBox(approval: [:], deciding: false, error: nil, decide: { _ in }, returnToTerminal: returnToTerminal)
                    } else if let interaction {
                        SessionInteractionDock(interaction: interaction, model: model, sessionID: sessionID,
                                               onOpenTerminal: returnToTerminal, onOpenFile: openFile)
                    }
                    if let choice, let id = model.settledAssistantID {
                        ApprovalChoicePromptCard(id: id, prompt: choice) { answer in
                            draft = answer
                            submit(queueing: isQueueing)
                        }
                    }
                }
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
        }
    }

    private var bottomInsetContent: some View {
        VStack(spacing: 8) {
            agentDocks
            if !guestLinksStore.pendingMessagesForThread.isEmpty {
                GuestMessageApprovalBar(
                    messages: guestLinksStore.pendingMessagesForThread,
                    isBusy: guestLinksStore.isMutating || !guestJournal.busy.isEmpty,
                    canApprove: guestApprovalScope != nil,
                    error: guestLinksStore.lastError,
                    onApproveAndSend: { message in
                        approveAndSendGuestMessage(message)
                    },
                    onDismiss: { message in
                        Task { _ = await guestLinksStore.dismissMessage(id: message.id) }
                    }
                )
            }
            if let scope = conversationScope {
                GuestApprovalRecovery(journal: guestJournal, scope: scope, current: { recoveryScope })
            }
            if let error = model.queueError { ErrorText(text: error) }
            if let fileQuery = activeAtFileQuery, let session = store.session(sessionID) {
                ComposerFilePickerPopover(
                    hostID: session.hostID,
                    directory: session.directory,
                    query: fileQuery
                ) { hit in
                    insertAtFileAttachment(hit)
                }
            } else if let threadQuery = activeThreadLinkQuery {
                ComposerThreadLinkPopover(
                    query: threadQuery,
                    excludingSessionID: sessionID
                ) { picked in
                    Task { await attachThreadReference(picked) }
                }
            } else if let slashQuery = extractSlashQuery(from: draft) {
                SessionSlashPanel(
                    query: slashQuery, agent: model.transcriptAgent, availableCommands: model.availableCommands,
                    canCompact: canSendCompact, onCommand: selectCommand,
                    onSnippet: { snippet in
                        draft = snippet.body
                        focusDraft()
                    },
                    onManageSnippets: { showSnippetManager = true }
                )
            }
            if let clipboardOffer {
                ComposerClipboardFoldBanner(
                    previewTitle: clipboardOffer.title,
                    onAttach: {
                        contextAttachments.append(clipboardOffer)
                        self.clipboardOffer = nil
                    },
                    onDismiss: {
                        self.clipboardOffer = nil
                    }
                )
            }
            SessionPendingAttachmentChips(attachments: attachmentBinding ?? $ownPendingAttachments)
            if let scope = recoveryScope {
                LegacyDraftRecovery(keys: [.scoped(.chat, scope.session), .sessionChat(sessionID: sessionID)],
                                    destination: .scoped(.chat, scope), text: composerDraft)
            }
            ComposerContextChipsBar(
                attachments: $contextAttachments,
                scope: recoveryScope,
                currentScope: { recoveryScope }
            ) { item in
                Task { await retryQueuedAttachment(item) }
            }
            if let simulator, !simulator.queuedAnnotations.isEmpty {
                SimulatorAnnotationChips(simulator: simulator, dark: claude ? palette.terminalDark : palette.dark)
            }
            if let error = simulator?.submissionError, error != model.error { ErrorText(text: error) }
            if continuousVoice.isActive || continuousVoice.state != .idle {
                ContinuousVoiceBar(controller: continuousVoice) {
                    continuousVoice.stop()
                }
            }
            CitationChipsBar(
                citations: citationState.citations,
                onRemove: { citationState.remove(id: $0) },
                onClearAll: { citationState.clear() }
            )
            if let scope = recoveryScope {
                PromptStashRecovery(scope: scope, currentScope: { recoveryScope })
                PromptStashBar(sessionKey: scope.storageKey, draft: composerDraft)
            }
            Group {
                if claude { tuiComposer } else { composer }
            }
            .id(conversationScope)
            .onChange(of: conversationScope) { _, _ in showModelPopover = false }
            .disabled(!scratch.chatReady || draftScope != conversationScope)
        }
        .padding(.horizontal, 10)
        .padding(.top, 6)
        .padding(.bottom, 8)
        .padding(.leading, simulator?.stashedSide == .left ? 24 : 0)
        .padding(.trailing, simulator?.stashedSide == .right ? 24 : 0)
        .background(claude ? palette.terminalBackground : palette.chatCanvas)
        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { composerHeightChanged?($0) }
    }

    @ViewBuilder private var feedWithDock: some View {
        if claude {
            messageScrollView
                .overlay(alignment: .bottomTrailing) {
                    ClaudeSessionChatJumpOverlay(
                        scrollHUD: scrollHUD, model: model,
                        onScrollToTarget: { scrollToTarget(id: $0) },
                        onScrollToBottom: { scrollToBottom(animated: true) }
                    )
                }
                .safeAreaInset(edge: .bottom) { bottomInsetContent }
        } else {
            VStack(spacing: 0) {
                messageScrollView
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .chatScrollFade()
                    .overlay {
                        SessionChatJumpOverlay(
                            scrollHUD: scrollHUD, model: model,
                            onScrollToTarget: { scrollToTarget(id: $0) },
                            onScrollToBottom: { scrollToBottom(animated: true) }
                        )
                    }
                bottomInsetContent
            }
        }
    }

    private var chatBodyWithScrollEvents: some View {
        feedWithDock
            .onChange(of: model.transcriptEntriesRevision) { _, _ in
                if visible, !model.showingHistoryWindow, VoiceSummarySpeaker.shared.autoSpeakEnabled,
                   let latest = transcript.entries.last(where: { $0.kind == "assistant" && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
                   latest.id != lastSpokenEntryID {
                    lastSpokenEntryID = latest.id
                    VoiceSummarySpeaker.shared.speakSummary(of: latest.text)
                }
            }
            .task(id: lookupRequest) {
                if let request = lookupRequest { await locateMessage(request) }
            }
            .safeAreaInset(edge: .top, spacing: 0) { historyStatus }
            .onChange(of: model.transcriptIdentity) { old, new in
                if !old.isEmpty, old != new {
                    cancelLookup()
                    scrollHUD.resetForScrollToBottom()
                    scrollToBottom(animated: false)
                }
            }
            .onChange(of: focused) { _, value in
                if value {
                    scrollHUD.following = true
                    scrollToBottom(animated: false)
                }
            }
            // Hidden behind the terminal, typing must reach the terminal, not this draft.
            .onChange(of: visible) { _, value in
                if value {
                    NotificationDismissalLedger.shared.activeSessionID = sessionID
                    talkBar = VoiceSettings.shared.preferences.talkBar
                    prewarmRecentRows()
                    if scrollHUD.following && lookupRequest == nil { scrollToBottom(animated: false) }
                    model.wake()
                } else {
                    if NotificationDismissalLedger.shared.activeSessionID == sessionID {
                        NotificationDismissalLedger.shared.activeSessionID = nil
                    }
                    focused = false
                    continuousVoice.stop()
                }
            }
            .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { chatHeight = $0 }
    }

    private var chatWithLifecycle: some View {
        chatBodyWithScrollEvents
            .onAppear {
                talkBar = VoiceSettings.shared.preferences.talkBar
                prewarmRecentRows()
                if visible {
                    NotificationDismissalLedger.shared.activeSessionID = sessionID
                    if scrollHUD.following && lookupRequest == nil { scrollToBottom(animated: false) }
                }
            }
            .onChange(of: stashSessionKey) { _, _ in
                stopGuard = ComposerStopGuard()
                citationState = CitationComposerState()
            }
            .onChange(of: palette.dark) { _, _ in prewarmRecentRows() }
            .onChange(of: claude) { _, _ in prewarmRecentRows() }
            .onDisappear {
                if embeddedScratch == nil { ownScratch.presented = false }
                model.closeHistoryWindow()
                continuousVoice.stop()
                if NotificationDismissalLedger.shared.activeSessionID == sessionID {
                    NotificationDismissalLedger.shared.activeSessionID = nil
                }
            }
            .task(id: conversationScope) {
                let scope = conversationScope
                if draftScope != scope {
                    continuousVoice.stop()
                    contextAttachments = []
                    ownPendingAttachments = []
                    showAttachments = false
                    draftScope = nil
                }
                guard let scope, scope.isAgent else { return }
                if embeddedScratch == nil {
                    ownScratch.presented = false
                    ownScratch = SessionScratch.session(scope)
                    ownScratch.presented = true
                }
                let original = scratch
                guard original.matches(scope), await original.restoreChat(), !Task.isCancelled,
                      conversationScope == scope, original === scratch else { return }
                draftScope = scope
            }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active { DraftPersistenceHelper.shared.flush() }
                if phase == .background { continuousVoice.stop() }
            }
            .task(id: visible ? continuousVoiceToggleSignal : nil) {
                guard !Task.isCancelled, visible, let handledContinuousVoiceSignal,
                      continuousVoiceToggleSignal != handledContinuousVoiceSignal.wrappedValue else { return }
                handledContinuousVoiceSignal.wrappedValue = continuousVoiceToggleSignal
                toggleContinuousVoice()
            }
            .onChange(of: talkBar) { _, talk in
                if visible { focused = !talk }
            }
    }

    private var chatWithToolbar: some View {
        chatWithLifecycle
            .foregroundStyle(claude ? palette.terminalText : palette.ink).background(claude ? palette.terminalBackground : palette.chatCanvas)
            .navigationTitle(embedded ? "" : store.session(sessionID)?.name ?? "会话聊天").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                // Embedded, the terminal screen owns the header and the polling.
                if !embedded {
                    ToolbarItem(placement: .topBarLeading) { Button("终端", systemImage: "terminal", action: returnToTerminal) }
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        Menu("工作流", systemImage: "bolt.badge.clock") {
                            if onRunProjectScript != nil {
                                Button("工作流与项目脚本") { showProjectScriptsSheet = true }
                            }
                            if SessionHandoffClient.supportsHandoff(store) {
                                Button("压缩交接新会话") { showHandoffSheet = true }
                            }
                        }
                        .disabled(store.session(sessionID) == nil || (onRunProjectScript == nil && !SessionHandoffClient.supportsHandoff(store)))
                        if SessionCheckpointClient.isSupported(store) {
                            Button("快照与回滚", systemImage: "clock.arrow.circlepath") { showCheckpoints = true }
                        }
                        if store.isRemote {
                            Button("访客分享链接", systemImage: "person.2.badge.plus") {
                                guestLinksStore.configure(threadId: sessionID, macClient: store.client(forSessionID: sessionID))
                                showGuestShareSheet = true
                            }
                            .accessibilityIdentifier("sessionChat.guestShare")
                        }
                        Button("会话时间线", systemImage: "clock.arrow.trianglehead.counterclockwise.rotate.90") { showTimelineSheet = true }
                        Button("刷新", systemImage: "arrow.clockwise") { model.refresh += 1 }
                    }
                }
            }
    }

    private var chatWithAttachments: some View {
        chatWithToolbar
            .sheet(isPresented: $showAttachments) {
                NavigationStack {
                    TerminalAttachmentView(sessionID: sessionID, scope: conversationScope, isCurrent: { $0 == conversationScope }, initialPicker: attachmentPicker) { attachment in
                        pendingAttachments.append(attachment)
                        showAttachments = false
                        if visible && !talkBar { focused = true }
                    }
                }
            }
            .sheet(item: $openedFile) { RemoteFilePreview(file: $0) }
            .sheet(isPresented: $showSnippetManager) {
                PromptSnippetManagerSheet()
                    .environment(\.moshiPalette, palette)
                    .tint(palette.link)
            }
            .sheet(isPresented: $showTimelineSheet) {
                SessionTimelineSheet(
                    transcript: transcript,
                    hostID: store.session(sessionID)?.hostID ?? "local",
                    sessionDirectory: store.session(sessionID)?.directory ?? "",
                    onJumpToMessage: { messageID in
                        model.closeHistoryWindow()
                        scrollHUD.following = false
                        scrollToTarget(id: messageID)
                    },
                    onOpenFile: { resolvedPath in
                        openFile(resolvedPath)
                    }
                )
                .environment(\.moshiPalette, palette)
                .tint(palette.link)
            }
    }

    private var chatWithWorkflowSheets: some View {
        chatWithAttachments
            .sheet(isPresented: $showCheckpoints) {
                if let session = store.session(sessionID) {
                    SessionCheckpointSheet(sessionID: session.id, hostID: session.hostID, directory: session.directory)
                        .environment(\.moshiPalette, palette)
                        .tint(palette.link)
                }
            }
            .sheet(isPresented: $showHandoffSheet) {
                SessionHandoffSheet(sessionID: sessionID, onOpenThread: onOpenLaunchedThread)
                .environment(\.moshiPalette, palette)
                .tint(palette.link)
            }
            .sheet(isPresented: $showGuestShareSheet) {
                GuestShareSheet(
                    store: guestLinksStore,
                    threadTitle: store.session(sessionID)?.name ?? "会话"
                )
                .environment(\.moshiPalette, palette)
                .tint(palette.link)
                .presentationDragIndicator(.visible)
            }
            .sheet(isPresented: $showProjectScriptsSheet, onDismiss: {
                if let command = selectedProjectCommand {
                    selectedProjectCommand = nil
                    onRunProjectScript?(command)
                }
            }) {
                if let session = store.session(sessionID) {
                    ProjectScriptsSheet(
                        hostID: session.hostID,
                        directory: session.directory,
                        sessionName: session.name,
                        lastError: model.error ?? "",
                        onRunInTerminal: { selectedProjectCommand = $0 },
                        onInsertPrompt: { prompt in
                            draft += draft.isEmpty ? prompt : "\n\n" + prompt
                            focusDraft()
                        }
                    )
                    .environment(\.moshiPalette, palette)
                    .tint(palette.link)
                }
            }
    }

    var body: some View {
        if store.session(sessionID)?.isStructuredChat == true {
            RemoteStructuredChatView(sessionID: sessionID)
        } else {
            terminalChat
        }
    }

    private var terminalChat: some View {
        chatWithWorkflowSheets
            .chatLinkPreviews(hostID: store.session(sessionID)?.hostID, workingDirectory: store.session(sessionID)?.directory)
            .task(id: "\(stashSessionKey)-\(store.connectionGeneration)-\(scenePhase)-\(agent == nil ? model.refresh : -1)") {
                guard agent == nil, scenePhase == .active else { return }
                await model.run(store: store, sessionID: sessionID) { true }
            }
            .task(id: "\(sessionID)-\(visible)-\(scenePhase == .active)-\(store.connectionGeneration)") {
                guestLinksStore.configure(threadId: sessionID, macClient: store.client(forSessionID: sessionID))
                guard visible, scenePhase == .active, store.isRemote, store.client(forSessionID: sessionID) != nil else { return }
                while !Task.isCancelled {
                    await guestLinksStore.refresh(silent: true)
                    do { try await Task.sleep(for: .seconds(12)) } catch { return }
                }
            }
    }

    private func approveAndSendGuestMessage(_ message: PendingGuestMessage) {
        let connection = store.connectionGeneration
        guard let scope = guestApprovalScope else { return }
        Task {
            let sent = await guestJournal.approve(message, in: scope, links: guestLinksStore) {
                store.connectionGeneration == connection && guestApprovalScope == scope
            } enqueue: { text in
                await model.enqueue(text, in: scope, store: store)
            }
            MoshiHaptics.play(sent ? .send : .errorOrAbort)
            if sent { scrollHUD.following = true }
        }
    }

    private func attachInlineDiffReview(_ attachment: ComposerContextAttachment) {
        if !contextAttachments.contains(where: { $0.title == attachment.title && $0.content == attachment.content }) {
            contextAttachments.append(attachment)
        }
        focusDraft()
    }

    private func applyQuickDiffPrompt(_ prompt: String) {
        draft = draft.isEmpty ? prompt : draft + "\n\n" + prompt
        focusDraft()
    }

    private func openFile(_ rawPath: String) {
        guard let session = store.session(sessionID) else { return }
        focused = false
        openedFile = .init(hostID: session.hostID, path: rawPath, workingDirectory: session.directory)
    }

    private func openAttachment(_ attachment: ParsedUserAttachment) {
        guard let session = store.session(sessionID) else { return }
        focused = false
        openedFile = .init(hostID: session.hostID, path: attachment.rawPath, workingDirectory: session.directory,
                           attachment: attachment)
    }

    // MARK: Composer

    private var stateText: (String, Color) {
        guard isConnectedTranscript else {
            return (model.error == nil ? "正在连接" : "未识别会话", palette.faint)
        }
        return switch AgentActivity(model.transcriptState) {
        case .working: ("正在处理", palette.working)
        case .waiting: ("等你确认", palette.needDot)
        default: ("已连接", palette.okDot)
        }
    }

    private var agentDisplayName: String {
        switch model.transcriptAgent {
        case "codex": "Codex"
        case "antigravity": "Antigravity"
        case "claude": "Claude Code"
        case "": "Agent"
        default: model.transcriptAgent.capitalized
        }
    }

    private var modelName: String {
        if !model.transcriptModel.isEmpty { return model.transcriptModel }
        switch model.transcriptAgent {
        case "codex": return "Codex"
        case "antigravity": return "Antigravity"
        case "claude": return "Claude"
        default: return model.transcriptAgent
        }
    }

    private var shortModelLabel: String { AgentTranscript.shortModelName(modelName) }

    private var voiceContext: VoiceContext {
        let session = store.session(sessionID)
        let names = [session?.name, session.flatMap { store.host($0.hostID)?.name }, modelName]
            .compactMap { $0 }.filter { !$0.isEmpty }
        return VoiceContext(
            names: names,
            recentText: transcript.entries.reversed().lazy.filter { $0.kind != "thinking" }
                .prefix(8).reversed().map(\.text).joined(separator: "\n"),
            agentLine: transcript.entries.last { $0.kind == "assistant" }?.text
        )
    }

    private var voiceReleaseTitle: String {
        VoiceSettings.shared.preferences.afterRelease.title(terminal: false)
    }

    // Recognition can finish after the pane has switched to another Agent.
    private var voiceFinished: (String, VoiceZone) -> Void {
        let scope = conversationScope
        let connection = store.connectionGeneration
        return { text, zone in
            guard let scope, scope == conversationScope, scope == draftScope,
                  connection == store.connectionGeneration else { return }
            draft = SegmentedTranscript.join(draft, text)
            guard zone == .send, VoiceSettings.shared.preferences.afterRelease == .send else { return }
            let queueing = isQueueing
            if !sendDisabled(queueing: queueing) { submit(queueing: queueing) }
        }
    }

    private func switchToTalkBar() {
        focused = false
        talkBar = true
        VoiceSettings.shared.preferences.talkBar = true
    }

    private func focusDraft() {
        if talkBar {
            talkBar = false
            VoiceSettings.shared.preferences.talkBar = false
        }
        if visible { focused = true }
    }

    private func voiceComposerInput(background: Color, foreground: Color, secondary: Color, previewFont: Font = .subheadline) -> some View {
        VStack(spacing: 6) {
            if !draft.isEmpty {
                VoiceDraftPreview(text: draft, font: previewFont, foreground: foreground, secondary: secondary,
                                  background: background, terminal: true, edit: focusDraft)
            }
            HoldToTalkButton(background: background, foreground: foreground, terminal: true, height: 38,
                             title: draft.isEmpty ? "按住 说话" : "按住 接着说", canEdit: true,
                             releaseTitle: voiceReleaseTitle, context: { voiceContext }, finished: voiceFinished)
        }
    }

    private var modelPickerBindings: ([MinimalAgentOption], Binding<String>, Binding<MinimalEffortLevel>) {
        let prefs = MinimalComposerPreferences.shared
        let liveBrand = MinimalComposerModelCatalog.brandKey(for: model.transcriptAgent)
        let resolvedModels: [MinimalAgentOption] = {
            if !liveBrand.isEmpty,
               let match = MinimalAgentOption.defaults.first(where: { $0.brand == liveBrand }) {
                var reordered = MinimalAgentOption.defaults.filter { $0.id != match.id }
                let label = shortModelLabel.isEmpty ? match.shortLabel : shortModelLabel
                let custom = MinimalAgentOption(
                    id: match.id, brand: match.brand, provider: match.provider,
                    model: modelName.isEmpty ? match.model : modelName,
                    shortLabel: label, isClaude: match.isClaude,
                    agentCLI: match.agentCLI, dailyChatModelID: nil,
                    launchModelID: match.launchModelID, supportedEfforts: match.supportedEfforts
                )
                reordered.insert(custom, at: 0)
                return reordered
            }
            return MinimalAgentOption.defaults
        }()
        let modelSelection = Binding<String>(
            get: {
                if !liveBrand.isEmpty, let match = resolvedModels.first(where: { $0.brand == liveBrand }) {
                    return match.id
                }
                return prefs.selectedAgentID
            },
            set: { nextID in
                prefs.selectedAgentID = nextID
                if let picked = resolvedModels.first(where: { $0.id == nextID }), picked.brand != liveBrand {
                    draft = "/model "
                    focusDraft()
                }
            }
        )
        let effortSelection = Binding<MinimalEffortLevel>(
            get: {
                guard let model = resolvedModels.first(where: { $0.id == modelSelection.wrappedValue }) else { return .auto }
                return prefs.effort(for: model)
            },
            set: { level in
                if let model = resolvedModels.first(where: { $0.id == modelSelection.wrappedValue }) {
                    prefs.setEffort(level, for: model)
                }
            }
        )

        return (resolvedModels, modelSelection, effortSelection)
    }

    private var composer: some View {
        let queueing = isQueueing
        let canSend = !sendDisabled(queueing: queueing)
        let prefs = MinimalComposerPreferences.shared
        let (resolvedModels, modelSelection, effortSelection) = modelPickerBindings
        return VStack(alignment: .trailing, spacing: 4) {
            if queueing {
                Text("发送的消息会在本轮结束后送达")
                    .font(.caption2).foregroundStyle(palette.secondary).padding(.horizontal, 14)
            }
            if talkBar {
                VStack(spacing: 6) {
                    if !draft.isEmpty {
                        VoiceDraftPreview(
                            text: draft,
                            font: .subheadline,
                            foreground: palette.ink,
                            secondary: palette.secondary,
                            background: palette.fill,
                            edit: focusDraft
                        )
                    }
                    HStack(spacing: 8) {
                        Button {
                            focusDraft()
                        } label: {
                            Image(systemName: "keyboard")
                                .font(.callout.weight(.medium))
                                .foregroundStyle(palette.ink)
                                .frame(width: 38, height: 38)
                                .background(palette.fill, in: Circle())
                                .controlHitTarget()
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("切换到键盘")
                        .accessibilityIdentifier("voice.keyboard")

                        HoldToTalkButton(
                            background: palette.fill,
                            foreground: palette.ink,
                            height: 40,
                            title: draft.isEmpty ? "按住 说话" : "按住 接着说",
                            canEdit: true,
                            releaseTitle: voiceReleaseTitle,
                            context: { voiceContext },
                            finished: voiceFinished
                        )

                        if isWorking, let effectiveInterrupt {
                            ComposerStopButton(guardState: stopGuard, accessibilityID: "sessionChat.interrupt",
                                               onStop: effectiveInterrupt)
                                .disabled(model.interrupting)
                        }

                        if canSend, !isSending {
                            Button {
                                submit(queueing: queueing)
                            } label: {
                                Image(systemName: "arrow.up")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(palette.invertedFg)
                                    .frame(width: 38, height: 38)
                                    .background(palette.invertedBg, in: Circle())
                                    .controlHitTarget()
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(queueing ? "本轮结束后发送" : "发送")
                            .accessibilityIdentifier("voice.send")
                        }
                    }
                }
                .padding(.horizontal, 6)
            } else {
                MinimalCapsuleComposer(
                    text: composerDraft,
                    placeholder: "继续发消息…",
                    context: .work,
                    models: resolvedModels,
                    selectedModelID: modelSelection,
                    effort: effortSelection,
                    contextRing: contextRing,
                    modelPopover: $showModelPopover,
                    permissionLabel: prefs.permission,
                    hasAttachments: hasSendExtras,
                    playsSendHaptic: false,
                    canSend: canSend,
                    isSendingOrRunning: isSending,
                    isSending: isSending,
                    isWorking: isWorking,
                    stopAccessibilityID: "sessionChat.interrupt",
                    inputAccessibilityID: "sessionChat.draft",
                    sendAccessibilityID: queueing ? "sessionChat.queue" : "sessionChat.send",
                    stopGuard: stopGuard,
                    onStop: effectiveInterrupt,
                    voice: MinimalCapsuleVoiceConfig(
                        canEdit: true,
                        releaseTitle: { voiceReleaseTitle },
                        context: { voiceContext },
                        onFinished: voiceFinished,
                        onSwitchToTalkBar: switchToTalkBar
                    ),
                    callbacks: MinimalCapsuleComposerCallbacks(
                        onPhotos: canUpload ? { openAttachments(.photos) } : nil,
                        onFiles: canUpload ? { openAttachments(.files) } : nil,
                        onVoice: switchToTalkBar,
                        onPermission: {
                            draft = "/status"
                            focusDraft()
                        },
                        onReferenceRepoFile: {
                            MoshiHaptics.play(.selection)
                            if draft.isEmpty || draft.hasSuffix(" ") || draft.hasSuffix("\n") {
                                draft += "@"
                            } else {
                                draft += " @"
                            }
                            focusDraft()
                        },
                        onOpenTerminal: returnToTerminal
                    ),
                    onSend: { submit(queueing: queueing) }
                )
                .padding(.horizontal, 6)
                .focused($focused)
            }
        }
        .onChange(of: VoiceSettings.shared.preferences.talkBar) { _, newValue in
            if talkBar != newValue { talkBar = newValue }
        }
    }

    private func toggleContinuousVoice() {
        if continuousVoice.isActive {
            continuousVoice.stop()
        } else {
            focused = false
            let scope = conversationScope
            let connection = store.connectionGeneration
            continuousVoice.start(contextualStrings: voiceContext.names) { spoken in
                guard let scope, scope == conversationScope, scope == draftScope,
                      connection == store.connectionGeneration else { return }
                draft = SegmentedTranscript.join(draft, spoken)
                if !sendDisabled(queueing: isQueueing) {
                    submit(queueing: isQueueing)
                }
            }
        }
    }

    private var canCompact: Bool {
        model.canCompact && !isQueueing && recoveryScope != nil && scratch.chatReady &&
            scratch.chatSubmission == nil && simulator?.isSubmitting != true
    }

    private var hasSendExtras: Bool {
        !contextAttachments.isEmpty || !pendingAttachments.isEmpty || !citationState.citations.isEmpty ||
            simulator?.queuedAnnotations.isEmpty == false
    }

    private var canSendCompact: Bool { canCompact && !hasSendExtras && loadingThreadLinkID == nil }

    private var contextRing: MinimalComposerContextConfig {
        let scope = recoveryScope
        let connection = store.connectionGeneration
        return MinimalComposerContextConfig(
            agent: model.transcriptAgent, usage: model.contextUsage,
            inferredMaxTokens: inferModelContextWindow(agent: model.transcriptAgent, model: model.transcriptModel),
            isCompacting: model.isCompacting, canCompact: canCompact
        ) {
            guard let scope, let identity = scope.transcriptIdentity else { return }
            showModelPopover = false
            // The card has its own action. Leave the user's draft and attachments intact.
            Task {
                guard connection == store.connectionGeneration, recoveryScope == scope, canCompact else { return }
                stopGuard.arm()
                let sent = await model.compact(store: store, sessionID: sessionID, transcriptIdentity: identity)
                MoshiHaptics.play(sent ? .send : .errorOrAbort)
            }
        }
    }

    /// Claude TUI: a bordered `>` prompt with ⏎, and the state line under it.
    private var tuiComposer: some View {
        let c = TUIColors(palette)
        let (state, color) = stateText
        let queueing = isQueueing
        let disabled = sendDisabled(queueing: queueing)
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .bottom, spacing: 8) {
                if let simulator, simulator.layout == .split {
                    SimulatorPickButton(simulator: simulator, dark: palette.terminalDark)
                } else {
                    Text(">").foregroundStyle(c.secondary).padding(.bottom, 6)
                }
                if store.supports(command: "mobile:session-upload-directory", forSessionID: sessionID) {
                    Button { openAttachments(nil) } label: { Text("[+]").foregroundStyle(c.blue).frame(width: 44, height: 44).contentShape(Rectangle()) }
                        .buttonStyle(.plain).padding(.bottom, 6).accessibilityLabel("添加文件或照片")
                }
                if talkBar {
                    voiceComposerInput(background: c.user, foreground: c.text, secondary: c.secondary, previewFont: TUIColors.font)
                    if isWorking, let effectiveInterrupt {
                        ComposerStopButton(guardState: stopGuard, accessibilityID: "sessionChat.interrupt",
                                           onStop: effectiveInterrupt)
                            .disabled(model.interrupting)
                    }
                } else {
                    TextField("", text: composerDraft, prompt: Text("说点什么，/ 看命令").foregroundColor(c.secondary), axis: .vertical)
                        .lineLimit(1...6).focused($focused).padding(.vertical, 6).foregroundStyle(c.text)
                        .accessibilityIdentifier("sessionChat.draft")
                }
                ComposerVoiceModeButton(
                    talk: $talkBar, tint: c.secondary, size: 44,
                    continuousVoiceActive: continuousVoice.isActive,
                    onToggleContinuousVoice: toggleContinuousVoice
                )
                if let scope = recoveryScope {
                    PromptStashButton(sessionKey: scope.storageKey, draft: composerDraft)
                }
                if !disabled || model.sending || simulator?.isSubmitting == true {
                    Button { submit(queueing: queueing) } label: {
                        Group {
                            if model.sending || simulator?.isSubmitting == true {
                                ProgressView().controlSize(.small)
                            } else {
                                Text("⏎").fontWeight(.bold)
                            }
                        }.foregroundStyle(disabled ? c.rule : c.orange).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }.buttonStyle(.plain).disabled(disabled)
                        .accessibilityLabel(queueing ? "本轮结束后发送" : "发送").accessibilityIdentifier(queueing ? "sessionChat.queue" : "sessionChat.send")
                        .keyboardShortcut(.return, modifiers: .command)
                } else if !talkBar {
                    HoldToTalkCircleButton(background: c.orange, foreground: palette.terminalBackground, size: 44,
                                           releaseTitle: voiceReleaseTitle, context: { voiceContext }, finished: voiceFinished)
                        .padding(.bottom, 2)
                }
            }.padding(.horizontal, 8).padding(.vertical, talkBar ? 4 : 0)
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(c.rule))
            HStack(spacing: 6) {
                Text("⏵ " + state).foregroundStyle(color == palette.faint ? c.secondary : c.orange)
                if queueing { Text("(发送的消息会在本轮结束后送达)").foregroundStyle(c.secondary) }
                Spacer(minLength: 4)
                let (models, selection, effort) = modelPickerBindings
                MinimalModelPicker(availableModels: models, selectedModelID: selection, effort: effort,
                                   showModelPopover: $showModelPopover, contextRing: contextRing)
                    .onChange(of: showModelPopover) { _, open in if open { focused = false } }
            }.font(.caption2.monospaced()).lineLimit(2)
        }.font(TUIColors.font)
    }

    private var empty: Bool {
        draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && contextAttachments.isEmpty
            && pendingAttachments.isEmpty
            && citationState.citations.isEmpty
    }

    private var activeAtFileQuery: String? {
        guard !draft.isEmpty else { return nil }
        let parts = draft.split(whereSeparator: { $0.isWhitespace })
        guard let last = parts.last, last.hasPrefix("@") else { return nil }
        return String(last.dropFirst())
    }

    private var activeThreadLinkQuery: String? {
        ThreadLinkHelper.activeThreadQuery(in: draft)
    }

    private func attachThreadReference(_ picked: TerminalSession) async {
        guard loadingThreadLinkID == nil else { return }
        let scope = conversationScope
        draft = ThreadLinkHelper.removeTrailingThreadToken(from: draft)
        let attachmentID = "thread:\(picked.id)"
        guard !contextAttachments.contains(where: { $0.id == attachmentID }) else { return }
        loadingThreadLinkID = picked.id
        defer { if loadingThreadLinkID == picked.id { loadingThreadLinkID = nil } }
        let chip: ComposerContextAttachment
        if SessionHandoffClient.supportsSummary(store),
           let summary = try? await SessionHandoffClient.summarizeThread(store: store, sessionID: picked.id) {
            chip = ThreadLinkHelper.makeAttachment(from: summary)
        } else {
            let preview = picked.preview?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let fallbackContent = "会话：\(picked.name)\n目录：\(picked.directory)" + (preview.isEmpty ? "" : "\n摘要：\(preview)")
            chip = ComposerContextAttachment(
                id: attachmentID,
                kind: .clipboardSnippet,
                title: "#\(picked.name)",
                subtitle: picked.agentType,
                content: fallbackContent,
                path: picked.directory
            )
        }
        guard scope == conversationScope else { return }
        contextAttachments.append(chip)
        focusDraft()
    }

    private func insertAtFileAttachment(_ hit: RemoteFileSearchHit) {
        if let range = draft.range(of: "@", options: .backwards) {
            draft.removeSubrange(range.lowerBound..<draft.endIndex)
            draft = draft.trimmingCharacters(in: .whitespaces)
        }
        let chip = ComposerContextAttachment(
            kind: .file,
            title: hit.name,
            subtitle: hit.relativePath,
            content: hit.relativePath,
            path: hit.relativePath
        )
        if !contextAttachments.contains(where: { $0.path == chip.path }) {
            contextAttachments.append(chip)
        }
    }

    private func checkClipboardForContext() {
        guard let clip = UIPasteboard.general.string,
              ClipboardContextDetector.shouldOfferFold(text: clip) else { return }
        let hash = clip.hashValue
        guard dismissedClipboardHash != hash else { return }
        dismissedClipboardHash = hash
        clipboardOffer = ClipboardContextDetector.makeAttachment(from: clip)
    }

    private var canUpload: Bool {
        conversationScope != nil && store.supports(command: "mobile:session-upload-directory", forSessionID: sessionID)
    }

    private func openAttachments(_ picker: TerminalAttachmentView.Picker?) {
        focused = false
        attachmentPicker = picker
        showAttachments = true
    }

    private func retryQueuedAttachment(_ item: QueuedAttachmentItem) async {
        guard let scope = item.scope, scope == recoveryScope else { return }
        let connection = store.connectionGeneration
        func current() -> Bool { connection == store.connectionGeneration && recoveryScope == scope }
        await AttachmentUploadQueue.shared.retry(id: item.id, in: scope, isCurrent: current) { queued, file in
            let remotePath = try await store.uploadQueuedFile(file, item: queued, scope: scope, isCurrent: current)
            guard current(), AttachmentUploadQueue.shared.items.contains(where: { $0.id == queued.id }) else { throw CancellationError() }
            contextAttachments.append(ComposerContextAttachment(kind: .file, title: queued.fileName,
                                                                 content: remotePath, path: remotePath))
        }
    }

    private func sendDisabled(queueing: Bool) -> Bool {
        guard recoveryScope != nil, scratch.chatReady, scratch.chatSubmission == nil, loadingThreadLinkID == nil else { return true }
        switch SessionSlashAction(draft: draft) {
        case .context, .model: return false
        case .compact: return !canSendCompact
        case .clear: if hasSendExtras { return true }
        case nil: break
        }
        if model.isCompacting { return true }
        if let simulator {
            return !simulator.canSubmit(draft, hasAttachments: !contextAttachments.isEmpty || !pendingAttachments.isEmpty,
                                        agent: model, store: store, sessionID: sessionID)
        }
        return empty || (queueing ? !model.canQueue(store: store) : model.sending)
    }

    private func selectCommand(_ item: SlashCommandCatalog.Command, completeOnly: Bool) {
        guard let query = extractSlashQuery(from: draft) else { return }
        if completeOnly || !query.chain.isEmpty || !item.runsImmediately {
            draft = applySlashCommand(item.name, to: draft)
            focusDraft()
            return
        }
        draft = "/" + item.name
        if !sendDisabled(queueing: isQueueing) { submit(queueing: isQueueing) }
    }

    private func submit(queueing: Bool) {
        let action = SessionSlashAction(draft: draft)
        if action == .context || action == .model {
            draft = ""
            if talkBar { focusDraft() }
            focused = false
            showModelPopover = true
            return
        }
        guard !sendDisabled(queueing: queueing) else { return }
        let target = scratch
        guard let scope = recoveryScope, target.matches(scope), let receipt = target.beginChatSend() else { return }
        if !stopGuard.stopGuarded { stopGuard.arm() }
        let originalDraft = action == .clear ? "/clear" : draft
        let connection = store.connectionGeneration
        let originalCitations = citationState
        let outgoingCitations = originalCitations.citations
        let outgoingAttachments = contextAttachments
        let outgoingUploads = pendingAttachments
        let withCitations = citationState.composePrompt(with: originalDraft)
        let withContext = ClipboardContextDetector.composeMessage(userText: withCitations, attachments: outgoingAttachments)
        let composed = SessionAttachmentParser.compose(draft: withContext, quotedPaths: outgoingUploads.map(\.quotedPath))

        Task {
            var sent = false
            defer { target.finishChatSend(receipt, sent: sent) }
            guard connection == store.connectionGeneration, recoveryScope == scope, target === scratch else { return }
            if case let .compact(focus) = action {
                guard let identity = scope.transcriptIdentity else { return }
                sent = await model.compact(focus: focus, store: store, sessionID: sessionID, transcriptIdentity: identity)
            } else if let simulator {
                sent = await simulator.submit(message: composed, agent: model, store: store, sessionID: sessionID)
            } else if queueing {
                sent = await model.enqueue(composed, in: scope, store: store)
            } else {
                sent = await model.send(composed, store: store, sessionID: sessionID, transcriptIdentity: scope.transcriptIdentity)
            }
            guard sent else { MoshiHaptics.play(.errorOrAbort); return }
            guard connection == store.connectionGeneration, conversationScope == scope, target === scratch,
                  citationState === originalCitations else { return }
            let sentCitationIDs = Set(outgoingCitations.map(\.id))
            let sentContextIDs = Set(outgoingAttachments.map(\.id))
            let sentUploadIDs = Set(outgoingUploads.map(\.id))
            for id in sentCitationIDs { citationState.remove(id: id) }
            contextAttachments.removeAll { sentContextIDs.contains($0.id) }
            pendingAttachments.removeAll { sentUploadIDs.contains($0.id) }
            MoshiHaptics.play(.send)
            scrollHUD.following = true
        }
    }

    // MARK: Queue for the next turn

    private var deliveringID: String? { conversationScope.flatMap { store.deliveringMessage(in: $0) } }
    private var queued: [QueuedAgentMessage] { model.queue(store: store, sessionID: sessionID)?.messages ?? [] }
    private func updateQueue(_ change: SessionQueueChange, snapshot: [QueuedAgentMessage]) {
        let generation = store.connectionGeneration
        let scope = conversationScope
        Task {
            guard generation == store.connectionGeneration, scope == conversationScope else { return }
            let saved = await model.updateQueue(store: store, sessionID: sessionID) { queue in
                guard generation == store.connectionGeneration, scope == conversationScope,
                      snapshot == queue.messages else { throw CancellationError() }
                try change.apply(to: &queue, scope: recoveryScope, delivering: deliveringID)
            }
            if saved { model.wake() }
        }
    }

    private func recoverQueued(_ message: QueuedAgentMessage) {
        guard let scope = recoveryScope else { return }
        let target = scratch
        let generation = store.connectionGeneration
        Task {
            guard generation == store.connectionGeneration, recoveryScope == scope, target === scratch else { return }
            if await model.moveToDraft(message, in: scope, scratch: target, store: store) { focusDraft() }
        }
    }
    private var queuedList: some View {
        let messages = queued
        let scope = recoveryScope
        let delivering = deliveringID
        let items = messages.map { message in
            var item = ChatQueueBarView.Item(id: message.id, text: message.text)
            item.failure = message.failure
            item.delivering = message.id == delivering
            item.steer = message.priority == .steer
            let eligible = scope.map(message.matches) == true && message.movingToDraft != true
            item.canRetry = eligible && item.failure != nil && !item.delivering
            item.locked = !eligible || item.failure != nil || item.delivering
            return item
        }
        let canMerge = items.count > 1 && !items.contains(where: \.locked)
        func change(_ action: SessionQueueChange) { updateQueue(action, snapshot: messages) }
        return ChatQueueBarView(
            items: items, paused: items.first?.failure != nil,
            onResume: items.first?.canRetry == true ? { if let first = items.first { change(.retry(first.id)) } } : nil,
            onSendAll: canMerge ? { change(.merge) } : nil,
            onMove: { change(.move($0, by: $1)) },
            onSteer: { change(.steer($0)); Haptics.select() },
            onEdit: scope == nil ? nil : { id in
                if let message = messages.first(where: { $0.id == id }) { recoverQueued(message) }
            },
            onRetry: { change(.retry($0)) }, onRemove: { change(.remove($0)) }
        )
    }

    private var latestChoicePrompt: ApprovalChoices.NumberedPrompt? {
        guard isConnectedTranscript, !model.effectiveWaiting, !model.effectiveWorking else { return nil }
        return model.cachedChoicePrompt
    }

    private func prewarmRecentRows() {
        let mode: ChatMarkdownCache.PrewarmMode = claude ? .markdownOnly : .nativeProseLayout
        model.viewport?.mode = mode
        model.prewarmRecentMarkdown(dark: claude ? palette.terminalDark : palette.dark, mode: mode)
    }

    private func scrollToBottom(animated: Bool) {
        model.closeHistoryWindow()
        model.readingHistory = false
        scrollCommand = .bottom(animated: animated)
    }

    private struct LookupRequest: Equatable {
        let id: String
        let identity: String
        let connection: UUID
        let external: Bool
    }

    private var lookupRequest: LookupRequest? {
        let external = externalMessageID?.wrappedValue
        guard visible, let id = external ?? (openedInitialMessage ? nil : initialMessageID),
              model.canLocateMessage || model.transcriptUnavailable || model.error != nil else { return nil }
        return LookupRequest(id: id, identity: model.transcriptIdentity,
                             connection: store.connectionGeneration, external: external != nil)
    }

    private func locateMessage(_ request: LookupRequest) async {
        lookupFailed = false
        let host = store.session(sessionID)?.hostID
        let cursor = model.transcript.cursor
        let found: Bool
        do {
            found = try await model.locateMessage(request.id) { offset in
                guard let host, store.session(sessionID)?.hostID == host,
                      store.connectionGeneration == request.connection,
                      model.transcriptIdentity == request.identity else { throw CancellationError() }
                let page = try await store.command("mobile:session-chat", input: [
                    "hostId": .string(host), "sessionId": .string(sessionID), "cursor": .string(cursor),
                    "identity": .string(request.identity), "beforeOffset": .number(Double(offset))
                ])
                guard request == lookupRequest, store.session(sessionID)?.hostID == host else { throw CancellationError() }
                return page
            }
        } catch is CancellationError {
            return
        } catch {
            found = false
        }
        guard !Task.isCancelled, request == lookupRequest else { return }
        openedInitialMessage = true
        if request.external { externalMessageID?.wrappedValue = nil }
        if found {
            scrollHUD.following = false
            scrollToTarget(id: request.id)
        } else {
            lookupFailed = true
        }
    }

    private func cancelLookup() {
        lookupFailed = false
        openedInitialMessage = true
        externalMessageID?.wrappedValue = nil
    }

    @ViewBuilder private var historyStatus: some View {
        if lookupFailed || model.showingHistoryWindow || model.searchingHistory {
            HStack {
                if model.searchingHistory {
                    ProgressView().controlSize(.small)
                    Text("正在查找历史消息")
                    Button("取消", action: cancelLookup)
                } else if lookupFailed {
                    Text("历史消息暂不可用")
                    Button("关闭") { lookupFailed = false }
                } else {
                    Text("正在查看历史片段")
                    Button("回到最新") {
                        scrollHUD.resetForScrollToBottom()
                        scrollToBottom(animated: false)
                    }
                }
            }
            .font(.subheadline)
            .padding(.horizontal, 14)
            .frame(minHeight: 44)
            .background(.regularMaterial, in: .rect(cornerRadius: 16))
            .accessibilityIdentifier("sessionChat.historyStatus")
        }
    }

    private func scrollToTarget(id targetID: String) {
        model.readingHistory = true
        let allBlocks = model.cachedBlocks
        if let matchIndex = model.cachedBlockIndexByID[targetID],
           allBlocks.indices.contains(matchIndex) {
            scrollCommand = .item(allBlocks[matchIndex].id, position: .top, animated: true)
        } else {
            scrollCommand = .item(targetID, position: .top, animated: true)
        }
    }
}

/// Apply to the same durable snapshot that was shown in the bar. Merging and
/// steering retain the normal next-idle-turn delivery and sequence checks.
enum SessionQueueChange {
    case move(String, by: Int), steer(String), retry(String), remove(String), merge

    func apply(to queue: inout AgentMessageQueue, scope: ConversationScope?, delivering: String?) throws {
        func eligible(_ message: QueuedAgentMessage) -> Bool {
            message.id != delivering && message.movingToDraft != true && scope.map(message.matches) == true
        }
        func ready(_ message: QueuedAgentMessage) -> Bool { eligible(message) && message.failure == nil }
        switch self {
        case .move(let id, let step):
            guard step == -1 || step == 1, let index = queue.messages.firstIndex(where: { $0.id == id }),
                  queue.messages.indices.contains(index + step), ready(queue.messages[index]),
                  ready(queue.messages[index + step]) else { throw CancellationError() }
            queue.messages.swapAt(index, index + step)
        case .steer(let id):
            guard let index = queue.messages.firstIndex(where: { $0.id == id }), ready(queue.messages[index]),
                  queue.messages.prefix(index).allSatisfy({ ready($0) || $0.id == delivering || $0.failure != nil })
            else { throw CancellationError() }
            queue.markSteer(id: id, inFlightID: delivering)
        case .retry(let id):
            guard let message = queue.messages.first(where: { $0.id == id }),
                  message.failure != nil, eligible(message) else { throw CancellationError() }
            queue.retry(id)
        case .remove(let id):
            guard id != delivering else { throw CancellationError() }
            queue.remove(id: id)
        case .merge:
            guard queue.messages.count > 1, queue.messages.allSatisfy(ready) else { throw CancellationError() }
            let text = queue.messages.map(\.text).joined(separator: "\n\n")
            queue.messages[0].text = text
            queue.messages.removeSubrange(1...)
        }
    }
}
