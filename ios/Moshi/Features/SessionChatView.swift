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
    var draftBinding: Binding<String>? = nil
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
    @Environment(\.scenePhase) private var scenePhase
    @State private var ownAgent = AgentSessionModel()
    @State private var ownDraft = ""
    @State private var scrollHUD = ChatScrollHUDState()
    @State private var scrollCommand: ChatFeedScrollCommand?
    @State private var showAttachments = false
    @State private var talkBar = VoiceSettings.shared.preferences.talkBar
    @State private var openedFile: RemoteFilePreview.Request?
    @State private var loadedPersistedDraft = false
    @State private var continuousVoice = ContinuousVoiceController()
    @State private var contextAttachments: [ComposerContextAttachment] = []
    @State private var ownPendingAttachments: [SessionPendingAttachment] = []
    @State private var clipboardOffer: ComposerContextAttachment?
    @State private var dismissedClipboardHash: Int?
    @State private var showSnippetManager = false
    @State private var showTimelineSheet = false
    @State private var showCheckpoints = false
    @State private var showHandoffSheet = false
    @State private var showGuestShareSheet = false
    @State private var showProjectScriptsSheet = false
    @StateObject private var guestLinksStore = GuestLinksStore(threadId: "")
    @State private var citationState = CitationComposerState()
    @State private var selectedProjectCommand: String?
    @State private var loadingThreadLinkID: String?
    @State private var openedInitialMessage = false
    @State private var lastSpokenEntryID: String?
    @FocusState private var focused: Bool
    private var model: AgentSessionModel { agent ?? ownAgent }
    private var claude: Bool { store.claudeStyle }
    private var transcript: AgentTranscript { model.transcript }
    private var isConnectedTranscript: Bool { !model.transcriptUnavailable && !model.transcriptIdentity.isEmpty }
    private var isQueueing: Bool {
        isConnectedTranscript && (["working", "waiting", "waiting_permission"].contains(model.transcriptState) || !queued.isEmpty)
    }
    private var stashSessionKey: String {
        let workspace = store.macClient?.credentials.pairingCacheKey ?? "local"
        return "\(workspace):\(sessionID)"
    }

    private var composerDraft: Binding<String> { draftBinding ?? $ownDraft }
    private var draft: String {
        get { composerDraft.wrappedValue }
        nonmutating set { composerDraft.wrappedValue = newValue }
    }
    private var pendingAttachments: [SessionPendingAttachment] {
        get { (attachmentBinding ?? $ownPendingAttachments).wrappedValue }
        nonmutating set { (attachmentBinding ?? $ownPendingAttachments).wrappedValue = newValue }
    }

    private var messageScrollView: some View {
        SessionChatFeed(
            sessionID: sessionID, model: model, scrollHUD: scrollHUD, scrollCommand: scrollCommand,
            visible: visible, simulator: simulator, agentDisplayName: agentDisplayName, modelName: modelName,
            interrupt: interrupt, returnToTerminal: returnToTerminal, dismissKeyboard: { focused = false },
            openFile: openFile, openAttachment: openAttachment,
            openCitation: { citation in
                guard let session = store.session(sessionID) else { return }
                focused = false
                openedFile = .init(hostID: session.hostID, path: citation.path,
                                   workingDirectory: session.directory, highlightLine: citation.startLine)
            },
            attachInlineDiffReview: attachInlineDiffReview, applyQuickDiffPrompt: applyQuickDiffPrompt,
            cite: { entry, label in
                citationState.add(role: entry.kind, roleLabel: label, text: entry.text)
                focusDraft()
            }
        )
        .id(stashSessionKey)
    }

    private var bottomInsetContent: some View {
        VStack(spacing: 8) {
            if model.waiting, claude {
                if let approval = model.answerableApproval {
                    ClaudeTUIApprovalBox(approval: approval, deciding: model.deciding, error: model.approvalError,
                                         decide: { allow in Task { await model.decide(allow, store: store, sessionID: sessionID) } }, returnToTerminal: returnToTerminal)
                } else {
                    ClaudeTUIApprovalBox(approval: [:], deciding: false, error: nil, decide: { _ in }, returnToTerminal: returnToTerminal)
                }
            } else if model.waiting {
                if let approval = model.answerableApproval {
                    AgentApprovalCard(approval: approval, deciding: model.deciding, error: model.approvalError,
                                      decide: { allow in Task { await model.decide(allow, store: store, sessionID: sessionID) } }, returnToTerminal: returnToTerminal)
                } else { AgentWaitingBanner(returnToTerminal: returnToTerminal) }
            }
            if let prompt = latestChoicePrompt, !model.sending {
                ApprovalChoicePromptCard(prompt: prompt) { answer in
                    draft = answer
                    submit(queueing: isQueueing)
                }
            }
            if !guestLinksStore.pendingMessagesForThread.isEmpty {
                GuestMessageApprovalBar(
                    messages: guestLinksStore.pendingMessagesForThread,
                    isBusy: guestLinksStore.isMutating,
                    error: guestLinksStore.lastError,
                    onApproveAndSend: { message in
                        approveAndSendGuestMessage(message)
                    },
                    onDismiss: { message in
                        Task { _ = await guestLinksStore.dismissMessage(id: message.id) }
                    }
                )
            }
            if !queued.isEmpty { queuedList }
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
            } else if !suggestions.isEmpty {
                suggestionList
            } else if let slashQuery = activeSlashSnippetQuery {
                ComposerSlashSnippetPopover(
                    query: slashQuery,
                    onSelect: { snippet in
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
            ComposerContextChipsBar(
                attachments: $contextAttachments,
                sessionID: sessionID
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
            PromptStashBar(sessionKey: stashSessionKey, draft: composerDraft)
            if claude { tuiComposer } else { composer }
        }
        .padding(.horizontal, 10)
        .padding(.top, 6)
        .padding(.bottom, 8)
        .padding(.leading, simulator?.stashedSide == .left ? 24 : 0)
        .padding(.trailing, simulator?.stashedSide == .right ? 24 : 0)
        .background(claude ? palette.terminalBackground : palette.background)
        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { composerHeightChanged?($0) }
    }

    private var chatBodyWithScrollEvents: some View {
        messageScrollView
            .onChange(of: model.transcriptEntriesRevision) { _, _ in
                openSearchMessageIfLoaded()
                openExternalMessageIfLoaded()
                if visible, VoiceSummarySpeaker.shared.autoSpeakEnabled,
                   let latest = transcript.entries.last(where: { $0.kind == "assistant" && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
                   latest.id != lastSpokenEntryID {
                    lastSpokenEntryID = latest.id
                    VoiceSummarySpeaker.shared.speakSummary(of: latest.text)
                }
            }
            .onChange(of: model.beforeOffset) { _, _ in
                openSearchMessageIfLoaded()
                openExternalMessageIfLoaded()
            }
            .onChange(of: model.transcriptIdentity) { old, new in
                if !old.isEmpty, old != new {
                    scrollHUD.resetForScrollToBottom()
                    scrollToBottom(animated: false)
                }
            }
            .onChange(of: externalMessageID?.wrappedValue, initial: true) { _, _ in
                openExternalMessageIfLoaded()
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
                    model.prewarmRecentMarkdown(dark: palette.dark)
                    if scrollHUD.following { scrollToBottom(animated: false) }
                    model.wake()
                    openSearchMessageIfLoaded()
                    openExternalMessageIfLoaded()
                } else {
                    if NotificationDismissalLedger.shared.activeSessionID == sessionID {
                        NotificationDismissalLedger.shared.activeSessionID = nil
                    }
                    focused = false
                    continuousVoice.stop()
                }
            }
            .overlay(alignment: .bottomTrailing) {
                SessionChatJumpOverlay(
                    scrollHUD: scrollHUD,
                    model: model,
                    onScrollToTarget: { scrollToTarget(id: $0) },
                    onScrollToBottom: { scrollToBottom(animated: true) }
                )
            }
            .safeAreaInset(edge: .bottom) {
                bottomInsetContent
            }
    }

    var body: some View {
        chatBodyWithScrollEvents
        .onAppear {
            talkBar = VoiceSettings.shared.preferences.talkBar
            model.prewarmRecentMarkdown(dark: palette.dark)
            if visible {
                NotificationDismissalLedger.shared.activeSessionID = sessionID
                if scrollHUD.following { scrollToBottom(animated: false) }
                openSearchMessageIfLoaded()
            }
        }
        .onChange(of: stashSessionKey) { _, _ in
            citationState = CitationComposerState()
        }
        .onChange(of: palette.dark) { _, dark in
            model.prewarmRecentMarkdown(dark: dark)
        }
        .onDisappear {
            continuousVoice.stop()
            if NotificationDismissalLedger.shared.activeSessionID == sessionID {
                NotificationDismissalLedger.shared.activeSessionID = nil
            }
        }
        .task(id: sessionID) {
            guard !loadedPersistedDraft, draft.isEmpty else { return }
            loadedPersistedDraft = true
            if let saved = await DraftPersistenceHelper.shared.load(for: .sessionChat(sessionID: sessionID)),
               draft.isEmpty {
                draft = saved
            }
        }
        .onChange(of: draft) { _, newValue in
            DraftPersistenceHelper.shared.save(newValue, for: .sessionChat(sessionID: sessionID))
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
        .foregroundStyle(claude ? palette.terminalText : palette.ink).background(claude ? palette.terminalBackground : palette.background)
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
                            guestLinksStore.configure(threadId: sessionID, macClient: store.macClient)
                            showGuestShareSheet = true
                        }
                        .accessibilityIdentifier("sessionChat.guestShare")
                    }
                    Button("会话时间线", systemImage: "clock.arrow.trianglehead.counterclockwise.rotate.90") { showTimelineSheet = true }
                    Button("刷新", systemImage: "arrow.clockwise") { model.refresh += 1 }
                }
            }
        }
        .sheet(isPresented: $showAttachments) {
            NavigationStack {
                TerminalAttachmentView(sessionID: sessionID) { attachment in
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
        .chatLinkPreviews(hostID: store.session(sessionID)?.hostID, workingDirectory: store.session(sessionID)?.directory)
        .task(id: "\(stashSessionKey)-\(store.connectionGeneration)-\(scenePhase)-\(agent == nil ? model.refresh : -1)") {
            guard agent == nil, scenePhase == .active else { return }
            await model.run(store: store, sessionID: sessionID) { true }
        }
        .task(id: "\(sessionID)-\(visible)-\(scenePhase == .active)-\(store.connectionGeneration)") {
            guestLinksStore.configure(threadId: sessionID, macClient: store.macClient)
            guard visible, scenePhase == .active, store.isRemote, store.macClient != nil else { return }
            while !Task.isCancelled {
                await guestLinksStore.refresh(silent: true)
                do { try await Task.sleep(for: .seconds(12)) } catch { return }
            }
        }
    }

    private func approveAndSendGuestMessage(_ message: PendingGuestMessage) {
        let connection = store.connectionGeneration
        Task {
            guard let approved = await guestLinksStore.approveMessage(id: message.id) else {
                MoshiHaptics.play(.errorOrAbort)
                return
            }
            guard connection == store.connectionGeneration, approved.threadId == sessionID else { return }
            let composed = GuestLinkFormatting.formatApprovedPrompt(for: approved)
            let identity = approved.transcriptIdentity
            if (identity != nil || isQueueing), model.canQueue(store: store) {
                updateQueue { $0.enqueue(composed, transcriptIdentity: identity) }
                model.wake()
                MoshiHaptics.play(.send)
                scrollHUD.following = true
            } else if await model.send(composed, store: store, sessionID: sessionID, transcriptIdentity: identity) {
                MoshiHaptics.play(.send)
                scrollHUD.following = true
            } else if connection == store.connectionGeneration {
                draft = draft.isEmpty ? composed : draft + "\n\n" + composed
                MoshiHaptics.play(.errorOrAbort)
            }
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
            recentText: transcript.entries.suffix(8).map(\.text).joined(separator: "\n"),
            agentLine: transcript.entries.last { $0.kind == "assistant" }?.text
        )
    }

    private var voiceReleaseTitle: String {
        VoiceSettings.shared.preferences.afterRelease.title(terminal: false)
    }

    private func voiceFinished(_ text: String, _ zone: VoiceZone) {
        draft = SegmentedTranscript.join(draft, text)
        guard zone == .send, VoiceSettings.shared.preferences.afterRelease == .send else { return }
        let queueing = isQueueing
        if !sendDisabled(queueing: queueing) { submit(queueing: queueing) }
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
                                  background: background, edit: focusDraft)
            }
            HoldToTalkButton(background: background, foreground: foreground, height: 38,
                             title: draft.isEmpty ? "按住 说话" : "按住 接着说", canEdit: true,
                             releaseTitle: voiceReleaseTitle, context: { voiceContext }, finished: voiceFinished)
        }
    }

    private var composer: some View {
        let queueing = isQueueing
        let canSend = !sendDisabled(queueing: queueing)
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
                    agentCLI: match.agentCLI, dailyChatModelID: nil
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
            get: { prefs.effort },
            set: { prefs.effort = $0 }
        )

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
                            background: palette.dark ? palette.fill : palette.card,
                            edit: focusDraft
                        )
                    }
                    HStack(spacing: 8) {
                        Button {
                            focusDraft()
                        } label: {
                            Image(systemName: "keyboard")
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(palette.ink)
                                .frame(width: 38, height: 38)
                                .background(palette.fill, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("切换到键盘")
                        .accessibilityIdentifier("voice.keyboard")

                        HoldToTalkButton(
                            background: palette.dark ? palette.fill : palette.card,
                            foreground: palette.ink,
                            height: 40,
                            title: draft.isEmpty ? "按住 说话" : "按住 接着说",
                            canEdit: true,
                            releaseTitle: voiceReleaseTitle,
                            context: { voiceContext },
                            finished: voiceFinished
                        )

                        if !draft.isEmpty, canSend, !(model.sending || simulator?.isSubmitting == true) {
                            Button {
                                Haptics.tap()
                                submit(queueing: queueing)
                            } label: {
                                Image(systemName: "arrow.up")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(palette.invertedFg)
                                    .frame(width: 38, height: 38)
                                    .background(palette.invertedBg, in: Circle())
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
                    permissionLabel: prefs.permission,
                    hasAttachments: !contextAttachments.isEmpty || !pendingAttachments.isEmpty,
                    canSend: canSend,
                    isSendingOrRunning: model.sending || simulator?.isSubmitting == true,
                    onStop: interrupt,
                    voice: MinimalCapsuleVoiceConfig(
                        canEdit: true,
                        releaseTitle: { voiceReleaseTitle },
                        context: { voiceContext },
                        onFinished: voiceFinished,
                        onSwitchToTalkBar: {
                            focused = false
                            talkBar = true
                            VoiceSettings.shared.preferences.talkBar = true
                        }
                    ),
                    callbacks: MinimalCapsuleComposerCallbacks(
                        onCamera: store.capabilities.contains("mobile:session-upload-directory") ? { focused = false; showAttachments = true } : nil,
                        onPhotos: store.capabilities.contains("mobile:session-upload-directory") ? { focused = false; showAttachments = true } : nil,
                        onFiles: store.capabilities.contains("mobile:session-upload-directory") ? { focused = false; showAttachments = true } : nil,
                        onVoice: {
                            focused = false
                            talkBar = true
                            VoiceSettings.shared.preferences.talkBar = true
                        },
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
            continuousVoice.start(contextualStrings: voiceContext.names) { spoken in
                draft = SegmentedTranscript.join(draft, spoken)
                if !sendDisabled(queueing: isQueueing) {
                    submit(queueing: isQueueing)
                }
            }
        }
    }

    private var modelMenu: some View {
        let (stateLabel, stateColor) = stateText
        let fullModelName = modelName
        let detail = stateLabel + (fullModelName.isEmpty ? "" : " · \(fullModelName)")
        return Menu {
            Button(detail) {}.disabled(true)
            Button("切换模型 (/model)", systemImage: "cpu") {
                draft = "/model "
                focusDraft()
            }
            Button("查看会话状态 (/status)", systemImage: "info.circle") {
                draft = "/status"
                focusDraft()
            }
        } label: {
            HStack(spacing: 5) {
                Circle().fill(stateColor).frame(width: 6, height: 6)
                Text(shortModelLabel.isEmpty ? stateLabel : shortModelLabel)
                    .font(.system(size: 13, weight: .semibold)).foregroundStyle(palette.ink).lineLimit(1)
            }.frame(minHeight: 34).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityLabel(detail).accessibilityIdentifier("sessionChat.model")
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
                if store.capabilities.contains("mobile:session-upload-directory") {
                    Button { focused = false; showAttachments = true } label: { Text("[+]").foregroundStyle(c.blue) }
                        .buttonStyle(.plain).padding(.bottom, 6).accessibilityLabel("添加文件或照片")
                }
                if talkBar {
                    voiceComposerInput(background: c.user, foreground: c.text, secondary: c.secondary, previewFont: TUIColors.font)
                } else {
                    TextField("", text: composerDraft, prompt: Text("说点什么，/ 看命令").foregroundColor(c.secondary), axis: .vertical)
                        .lineLimit(1...6).focused($focused).padding(.vertical, 6).foregroundStyle(c.text)
                        .accessibilityIdentifier("sessionChat.draft")
                }
                ComposerVoiceModeButton(
                    talk: $talkBar, tint: c.secondary, size: 30,
                    continuousVoiceActive: continuousVoice.isActive,
                    onToggleContinuousVoice: toggleContinuousVoice
                )
                PromptStashButton(sessionKey: stashSessionKey, draft: composerDraft)
                if !disabled || model.sending || simulator?.isSubmitting == true {
                    Button { submit(queueing: queueing) } label: {
                        Group {
                            if model.sending || simulator?.isSubmitting == true {
                                ProgressView().controlSize(.small)
                            } else {
                                Text("⏎").fontWeight(.bold)
                            }
                        }.foregroundStyle(disabled ? c.rule : c.orange).frame(minWidth: 28, minHeight: 32)
                    }.buttonStyle(.plain).disabled(disabled)
                        .accessibilityLabel(queueing ? "本轮结束后发送" : "发送").accessibilityIdentifier(queueing ? "sessionChat.queue" : "sessionChat.send")
                        .keyboardShortcut(.return, modifiers: .command)
                } else if !talkBar {
                    HoldToTalkCircleButton(background: c.orange, foreground: palette.terminalBackground, size: 28,
                                           releaseTitle: voiceReleaseTitle, context: { voiceContext }, finished: voiceFinished)
                        .padding(.bottom, 2)
                }
            }.padding(.horizontal, 8).padding(.vertical, talkBar ? 4 : 0)
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(c.rule))
            HStack(spacing: 6) {
                Text("⏵ " + state).foregroundStyle(color == palette.faint ? c.secondary : c.orange)
                if queueing { Text("(发送的消息会在本轮结束后送达)").foregroundStyle(c.secondary) }
                Spacer(minLength: 4)
                if !modelName.isEmpty { Text(modelName).foregroundStyle(c.secondary) }
            }.font(.system(size: 10.5, design: .monospaced)).lineLimit(1)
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
        contextAttachments.append(chip)
        focusDraft()
    }

    private var activeSlashSnippetQuery: String? {
        guard draft.hasPrefix("/"), !draft.contains(" "), !draft.contains("\n") else { return nil }
        return String(draft.dropFirst())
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

    private func retryQueuedAttachment(_ item: QueuedAttachmentItem) async {
        await AttachmentUploadQueue.shared.retry(id: item.id) { queued, data in
            let temp = FileManager.default.temporaryDirectory.appendingPathComponent(queued.fileName)
            try data.write(to: temp, options: .atomic)
            defer { try? FileManager.default.removeItem(at: temp) }
            let remotePath = try await store.uploadToSessionHost(temp, sessionID: sessionID)
            await MainActor.run {
                let chip = ComposerContextAttachment(
                    kind: .file,
                    title: queued.fileName,
                    content: remotePath,
                    path: remotePath
                )
                contextAttachments.append(chip)
            }
        }
    }

    private func sendDisabled(queueing: Bool) -> Bool {
        guard isConnectedTranscript, loadingThreadLinkID == nil else { return true }
        if let simulator {
            return !simulator.canSubmit(draft, hasAttachments: !contextAttachments.isEmpty || !pendingAttachments.isEmpty,
                                        agent: model, store: store, sessionID: sessionID)
        }
        return empty || (queueing ? !model.canQueue(store: store) : model.sending)
    }

    private func sendButton(queueing: Bool, disabled: Bool) -> some View {
        Button { submit(queueing: queueing) } label: {
            Group {
                if simulator?.isSubmitting == true || (disabled && model.sending) {
                    ProgressView().tint(palette.onAccent)
                } else {
                    Image(systemName: queueing ? "clock.arrow.circlepath" : "arrow.up").font(.system(size: 15, weight: .bold))
                }
            }.frame(width: 34, height: 34).foregroundStyle(palette.onAccent)
                .background(disabled ? palette.disabled : palette.accent, in: Circle())
        }.buttonStyle(.plain).disabled(disabled)
            .accessibilityLabel(queueing ? "本轮结束后发送" : "发送")
            .accessibilityIdentifier(queueing ? "sessionChat.queue" : "sessionChat.send")
            .keyboardShortcut(.return, modifiers: .command)
    }

    /// Slash commands the Agent's own TUI understands; typed as text, never run here.
    private var suggestions: [(String, String)] {
        guard draft.hasPrefix("/"), !draft.contains(" "), !draft.contains("\n") else { return [] }
        let commands: [(String, String)]
        switch model.transcriptAgent {
        case "codex":
            commands = [("/compact", "压缩上下文"), ("/diff", "看当前改动"), ("/review", "审一遍改动"), ("/model", "切换模型"), ("/status", "会话状态")]
        case "antigravity":
            commands = [("/compact", "压缩上下文"), ("/plan", "制定计划"), ("/goal", "设置目标"),
                        ("/grill-me", "追问需求"), ("/boost", "加速执行"), ("/schedule", "安排任务")]
        case "claude":
            commands = [("/compact", "压缩上下文"), ("/clear", "清空对话"), ("/review", "审一遍改动"), ("/model", "切换模型"), ("/cost", "本次花费"), ("/init", "生成 CLAUDE.md")]
        default:
            return []
        }
        return commands.filter { $0.0.hasPrefix(draft) && $0.0 != draft }
    }
    private var suggestionList: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("斜杠命令").font(.caption2.weight(.bold)).foregroundStyle(palette.secondary).padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 2)
            ForEach(suggestions, id: \.0) { command, detail in
                Button { draft = command + " " } label: {
                    HStack(spacing: 10) {
                        Text(command).font(.subheadline.monospaced().weight(.semibold))
                        Text(detail).font(.caption).foregroundStyle(palette.secondary)
                        Spacer()
                    }.padding(.horizontal, 12).padding(.vertical, 8).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityIdentifier("sessionChat.command\(command)")
            }
        }
        .background(palette.card, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(palette.line, lineWidth: 0.5))
    }

    private func submit(queueing: Bool) {
        let originalDraft = draft
        let origin = stashSessionKey
        let connection = store.connectionGeneration
        let originalCitations = citationState
        let outgoingCitations = originalCitations.citations
        let outgoingAttachments = contextAttachments
        let outgoingUploads = pendingAttachments
        let withCitations = citationState.composePrompt(with: originalDraft)
        let withContext = ClipboardContextDetector.composeMessage(userText: withCitations, attachments: outgoingAttachments)
        let composed = SessionAttachmentParser.compose(draft: withContext, quotedPaths: outgoingUploads.map(\.quotedPath))

        func didSend() {
            guard connection == store.connectionGeneration, origin == stashSessionKey, citationState === originalCitations else { return }
            if draft == originalDraft { draft = "" }
            let sentCitationIDs = Set(outgoingCitations.map(\.id))
            let sentContextIDs = Set(outgoingAttachments.map(\.id))
            let sentUploadIDs = Set(outgoingUploads.map(\.id))
            for id in sentCitationIDs { citationState.remove(id: id) }
            contextAttachments.removeAll { sentContextIDs.contains($0.id) }
            pendingAttachments.removeAll { sentUploadIDs.contains($0.id) }
            MoshiHaptics.play(.send)
            scrollHUD.following = true
        }

        if let simulator {
            Task {
                if await simulator.submit(message: composed, agent: model, store: store, sessionID: sessionID) {
                    didSend()
                }
            }
        } else if queueing {
            guard !composed.isEmpty, model.canQueue(store: store) else { return }
            updateQueue { $0.enqueue(composed) }
            didSend()
        } else {
            Task {
                if await model.send(composed, store: store, sessionID: sessionID) {
                    didSend()
                } else {
                    MoshiHaptics.play(.errorOrAbort)
                }
            }
        }
    }

    // MARK: Queue for the next turn

    private var queued: [QueuedAgentMessage] { model.queue(store: store, sessionID: sessionID)?.messages ?? [] }
    private func updateQueue(_ change: (inout AgentMessageQueue) -> Void) { model.updateQueue(store: store, sessionID: sessionID, change) }
    private var queuedList: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("本轮结束后按顺序发送 · \(queued.count)", systemImage: "clock").font(.caption2.weight(.semibold)).foregroundStyle(palette.secondary)
            ForEach(queued) { message in
                HStack(alignment: .top, spacing: 8) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 5) {
                            if message.priority == .steer {
                                Text("插队")
                                    .font(.caption2.weight(.bold))
                                    .foregroundStyle(palette.need)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(palette.needBackground, in: Capsule())
                            }
                            Text(message.text).font(.subheadline).lineLimit(3)
                        }
                        if let failure = message.failure { Text(failure).font(.caption2).foregroundStyle(palette.bad).lineLimit(3) }
                    }
                    Spacer(minLength: 4)
                    // The message being sent cannot be taken back: it may already have reached the Agent.
                    if message.id == model.inFlightID { ProgressView().frame(width: 32, height: 32).accessibilityLabel("正在发送") } else {
                    Menu {
                        if message.failure != nil { Button("重试", systemImage: "arrow.clockwise") { updateQueue { $0.retry(message.id) } } }
                        Button("插队纠偏 (Steer)", systemImage: "arrow.up.to.line") {
                            updateQueue { $0.markSteer(id: message.id, inFlightID: model.inFlightID) }
                            Haptics.select()
                        }
                        Button("改回草稿", systemImage: "pencil") {
                            var removed: QueuedAgentMessage?
                            updateQueue { removed = $0.remove(message.id) }
                            if let removed {
                                draft = removed.text + (draft.isEmpty ? "" : "\n" + draft)
                                focusDraft()
                            }
                        }
                        Button("删除", systemImage: "trash", role: .destructive) { updateQueue { _ = $0.remove(message.id) } }
                    } label: { Image(systemName: "ellipsis").frame(width: 32, height: 32) }
                        .accessibilityLabel("排队消息操作").accessibilityIdentifier("sessionChat.queued.menu")
                    }
                }
                .padding(.horizontal, 12).padding(.vertical, 8).background(palette.fill, in: .rect(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).stroke(message.failure == nil ? .clear : palette.bad.opacity(0.5)))
                .accessibilityElement(children: .contain).accessibilityIdentifier("sessionChat.queued")
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private var latestChoicePrompt: ApprovalChoices.NumberedPrompt? {
        guard isConnectedTranscript, !model.waiting, model.transcriptState != "working" else { return nil }
        return model.cachedChoicePrompt
    }

    private func scrollToBottom(animated: Bool) {
        model.readingHistory = false
        scrollCommand = .bottom(animated: animated)
    }

    private func openSearchMessageIfLoaded() {
        guard visible, !openedInitialMessage, let initialMessageID else { return }
        guard model.cachedBlockIndexByID[initialMessageID] != nil else {
            if model.historyError == nil { model.requestOlder() }
            return
        }
        openedInitialMessage = true
        scrollHUD.following = false
        scrollToTarget(id: initialMessageID)
    }

    private func openExternalMessageIfLoaded() {
        guard visible, let externalMessageID, let id = externalMessageID.wrappedValue else { return }
        guard model.cachedBlockIndexByID[id] != nil else {
            if model.historyError == nil { model.requestOlder() }
            return
        }
        externalMessageID.wrappedValue = nil
        scrollHUD.following = false
        scrollToTarget(id: id)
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
