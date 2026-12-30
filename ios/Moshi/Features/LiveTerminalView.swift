import SwiftUI
import UIKit
import MoshiCore

struct LiveTerminalScreen: View {
    private enum WorkspaceTool: String, Identifiable {
        case git, files, history, web, simulator, settings, worktrees, mcp, timeline
        var id: Self { self }
    }

    let sessionID: String
    private let messageID: String?
    /// The other sessions the title offers, and where this one lives.
    var switcher: SessionSwitcher? = nil
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var model: LiveTerminalModel
    @State private var showConnectingPill = false
    @State private var directInput = false
    /// The prompt whose floating card the user put away; a new prompt shows again.
    @State private var dismissedPrompt: String?
    /// Approval and queue recovery can temporarily take the user to the other mode.
    @State private var showChatOverride: Bool?
    @State private var initialProjectCommand: String?
    private struct ProjectCommand {
        let text: String
        let target: LiveTerminalModel.DraftTarget
    }
    @State private var selectedProjectCommand: ProjectCommand?
    @State private var replacementProjectCommand: ProjectCommand?
    @State private var confirmReplaceTerminalDraft = false
    @State private var showKeys = false
    /// Polled here, not in the chat, so the terminal shows the same prompt and
    /// queued messages still go out while the chat is closed.
    @State private var agent: AgentSessionModel

    init(sessionID: String, switcher: SessionSwitcher? = nil, store: WorkspaceStore? = nil,
         messageID: String? = nil, openChat: Bool = false, projectCommand: String? = nil) {
        self.sessionID = sessionID
        self.switcher = switcher
        self.messageID = messageID
        _showChatOverride = State(initialValue: messageID != nil || openChat ? true : projectCommand != nil ? false : nil)
        _initialProjectCommand = State(initialValue: projectCommand)
        if let store {
            let seeded = WarmSessionPool.shared.peekModels(for: sessionID, store: store)
            _model = State(initialValue: seeded.terminal)
            _agent = State(initialValue: seeded.agent)
        } else {
            _model = State(initialValue: LiveTerminalModel())
            _agent = State(initialValue: AgentSessionModel())
        }
    }
    @State private var simulator = SessionSimulatorController()
    private var conversationScope: ConversationScope? {
        agent.scope(store: store, sessionID: sessionID)
    }
    private var chatDraft: String { model.scratch.chatDraft }
    private var chatAttachments: [SessionPendingAttachment] { model.scratch.chatAttachments }
    private var scratchBinding: Bindable<SessionScratch> { Bindable(model.scratch) }
    @State private var continuousVoiceToggleSignal = 0
    @State private var handledContinuousVoiceSignal = 0
    @State private var chatComposerHeight: CGFloat = 84
    @State private var terminalComposerHeight: CGFloat = 84
    private var session: TerminalSession? { store.session(sessionID) }
    private var queueFailed: Bool { agent.queue(store: store, sessionID: sessionID)?.messages.first?.failure != nil }
    private var chatAvailable: Bool { session?.kind == .tmux && store.capabilities.contains("mobile:session-chat") }
    private var showChat: Bool {
        chatAvailable && (simulator.layout == .split || (showChatOverride ?? (store.preferences.resolvedDefaultSessionView == .chat)))
    }

    private var simulatorExpanded: Bool { simulator.layout == .expanded }
    @State private var showAttachments = false
    @State private var showImages = false
    @State private var showQuickCommands = false
    @State private var showCopyLines = false
    @State private var showCheckpoints = false
    @State private var showGuestShare = false
    @StateObject private var guestLinksStore = GuestLinksStore(threadId: "")
    @State private var showHandoff = false
    @State private var showProjectScripts = false
    @State private var showArtifacts = false
    @State private var splitRightPaneVisible = SplitWorkspaceLayoutPrefs.loadRightPaneVisible()
    @State private var splitSelectedPane = SplitWorkspaceLayoutPrefs.loadSelectedPane()
    @State private var splitRatio = SplitWorkspaceLayoutPrefs.loadRatio()
    @State private var viewportWidth: CGFloat = 0
    @State private var hasShownChat = false
    @State private var artifactMessageID: String?
    @State private var photos = RecentPhotos()
    @State private var uploadingImage = false
    @State private var presentedTool: WorkspaceTool?
    @State private var launchedThread: (id: String, error: String?)?
    /// Only the background ends the connection: pulling down Notification Centre or
    /// the app switcher makes the scene inactive, and the terminal should stay as it is.
    private var suspended: Bool { scenePhase == .background }
    private var isSplitCockpitActive: Bool {
        SplitWorkspaceLayoutPrefs.shouldUseSplit(width: Double(viewportWidth), isRegularWidth: horizontalSizeClass == .regular)
            && chatAvailable && !simulatorExpanded && simulator.layout != .split && session != nil
    }
    private var chatRenderingVisible: Bool { !simulatorExpanded && (isSplitCockpitActive || showChat) }
    private var terminalPaneVisible: Bool {
        guard !simulatorExpanded else { return false }
        if isSplitCockpitActive { return splitRightPaneVisible && splitSelectedPane == .terminal }
        return !showChat
    }
    private var terminalRenderingVisible: Bool { terminalPaneVisible && !suspended }
    private var warmScopeKey: String {
        "\(sessionID)-\(session?.hostID ?? "")-\(store.macClient.map(ObjectIdentifier.init)?.hashValue ?? 0)-\(store.remoteInstanceID ?? "")"
    }
    @State private var openedFile: RemoteFilePreview.Request?
    @State private var openedPreviewURL: URL?
    @State private var showScreenLinks = false
    @State private var screenLinks: [TerminalLinkTarget] = []
    @State private var selectedScreenLink: TerminalLinkTarget?
    private var canUpload: Bool { store.capabilities.contains("mobile:session-upload-directory") }
    /// The usable terminal height before the keyboard appeared.
    @State private var keyboardHold: CGFloat?
    @State private var terminalSize: CGSize = .zero
    @State private var contentBottom: CGFloat = .infinity
    @State private var measureScheduled = false
    @State private var holdRelease: Task<Void, Never>?

    private func measureContent() {
        let bottom = model.view?.contentBottom(visibleHeight: terminalSize.height) ?? .infinity
        if bottom != contentBottom { contentBottom = bottom }
    }

    /// Coalesce rendered frames while the keyboard is up so the cursor stays visible.
    private func scheduleMeasure() {
        guard terminalRenderingVisible, keyboardHold != nil, !measureScheduled else { return }
        measureScheduled = true
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(16))
            measureScheduled = false
            if terminalRenderingVisible, keyboardHold != nil { measureContent() }
        }
    }

    private func activateWarmSession() {
        let activated = WarmSessionPool.shared.activate(sessionID: sessionID, store: store,
                                                        nextSessionID: switcher?.nextSibling(after: sessionID))
        if model !== activated.terminal {
            model.scratch.presented = false
            model.onOpenDetectedFile = nil
            model.onOpenDetectedURL = nil
            model.fontSizeChanged = nil
            model.onRendered = nil
            model = activated.terminal
        }
        if agent !== activated.agent {
            agent = activated.agent
        }
        bindScratch()
        model.predictiveEchoEnabled = store.preferences.resolvedTerminalPredictiveEcho
        model.prefersBinaryStream = store.capabilities.contains("mobile:terminal-stream") || store.capabilities.isEmpty
        let file = $openedFile
        model.onOpenDetectedFile = { [store, sessionID] raw, line in
            guard let session = store.session(sessionID) else { return }
            file.wrappedValue = .init(hostID: session.hostID, path: raw, workingDirectory: session.directory, highlightLine: line)
        }
        let web = $openedPreviewURL
        model.onOpenDetectedURL = { web.wrappedValue = $0 }
        model.onRendered = { scheduleMeasure() }
        model.fontSizeChanged = { [store] size in _ = store.setTerminalSize(String(min(24, max(10, size)))) }
        WarmSessionPool.shared.setChatVisible(chatRenderingVisible, terminal: model)
        if let client = store.macClient, store.session(sessionID) != nil {
            RecentSessions.shared.note(sessionID)
            var preferences = store.preferences
            if preferences.lastTerminalSessionID != sessionID || preferences.lastTerminalMacFingerprint != client.credentials.fingerprint {
                preferences.lastTerminalSessionID = sessionID
                preferences.lastTerminalMacFingerprint = client.credentials.fingerprint
                store.preferences = preferences
            }
        }
    }

    private func bindScratch() {
        let next = conversationScope.map(SessionScratch.session) ?? SessionScratch()
        next.presented = true
        guard next !== model.scratch else { return }
        model.scratch.presented = false
        model.scratch = next
        directInput = next.directInput
    }

    private func reconnectSession() {
        WarmSessionPool.shared.reconnect(sessionID: sessionID, store: store)
        activateWarmSession()
    }

    private var terminalPresentation: some View {
        let sessionBackground = chatRenderingVisible && !store.claudeStyle ? palette.background : palette.terminalBackground
        return GeometryReader { geometry in
            VStack(spacing: 0) {
                if simulator.layout == .split {
                    SessionSimulatorSplitPane(simulator: simulator)
                        .frame(height: SessionSimulatorController.splitHeight(in: geometry.size))
                    SessionSimulatorGrabber(simulator: simulator)
                }
                sessionContent
            }
            .onAppear { viewportWidth = geometry.size.width }
            .onChange(of: geometry.size.width) { _, w in viewportWidth = w }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .opacity(simulatorExpanded ? 0 : 1)
            .allowsHitTesting(!simulatorExpanded)
            .accessibilityHidden(simulatorExpanded)
            .overlay {
                if simulator.isActive, model.scratch.matches(conversationScope) {
                    SessionSimulatorOverlay(simulator: simulator, agent: agent, sessionID: sessionID, scratch: model.scratch,
                                            attachments: scratchBinding.chatAttachments,
                                            composerHeight: chatRenderingVisible ? chatComposerHeight : terminalComposerHeight,
                                            chatAvailable: chatAvailable) {
                        if chatAvailable { showChatOverride = true }
                    }
                }
            }
        }
        .background(simulatorExpanded ? SessionSimulatorController.backdrop : sessionBackground, ignoresSafeAreaEdges: .all)
            .navigationTitle(session?.name ?? "终端").navigationBarTitleDisplayMode(.inline)
            .toolbar(simulatorExpanded ? .hidden : .visible, for: .navigationBar)
            .toolbarBackground(palette.background, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbarColorScheme(simulatorExpanded || palette.dark ? .dark : .light, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .principal) { sessionHeader }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if simulator.isActive {
                        Button { simulator.toggleFromToolbar() } label: {
                            Image(systemName: "macwindow.on.rectangle")
                                .overlay(alignment: .topTrailing) {
                                    Circle().fill(palette.ink).frame(width: 5, height: 5).offset(x: 4, y: -2)
                                }
                        }.accessibilityLabel("切换实时画面显示")
                    }
                    if isSplitCockpitActive {
                        Button {
                            withAnimation(.snappy(duration: 0.2)) {
                                splitRightPaneVisible.toggle()
                                SplitWorkspaceLayoutPrefs.saveRightPaneVisible(splitRightPaneVisible)
                            }
                        } label: {
                            Image(systemName: "sidebar.right")
                        }
                        .accessibilityLabel(splitRightPaneVisible ? "隐藏右侧面板" : "显示右侧面板")
                    }
                    if chatAvailable && !isSplitCockpitActive && !simulatorExpanded {
                        Button {
                            withAnimation(.snappy(duration: 0.2)) {
                                showChatOverride = !showChat
                            }
                        } label: {
                            EloLineIcon(kind: showChat ? .terminalBox : .chatBubble, size: 16, lineWidth: 1.85)
                                .foregroundStyle(palette.ink)
                        }
                        .accessibilityLabel(showChat ? "切真终端" : "返回对话")
                        .accessibilityIdentifier("terminal.modeFlip")
                    }
                    Menu { sessionMenu } label: {
                        EloLineIcon(kind: .more, size: 16)
                            .foregroundStyle(palette.ink)
                    }
                        .disabled(session == nil).accessibilityLabel("会话工具").accessibilityIdentifier("terminal.menu")
                }
            }
    }

    private var terminalWithSheets: some View {
        terminalPresentation
            .sheet(item: $presentedTool, onDismiss: openPendingLaunchedThread, content: workspaceSheet)
            .sheet(item: $openedFile) { RemoteFilePreview(file: $0) }
            .sheet(isPresented: Binding(get: { openedPreviewURL != nil }, set: { if !$0 { openedPreviewURL = nil } })) {
                if let session, let url = openedPreviewURL {
                    NavigationStack {
                        HostPreviewView(initialHostID: session.hostID, initialURL: url)
                            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { openedPreviewURL = nil } } }
                    }
                }
            }
            .sheet(isPresented: $showScreenLinks, onDismiss: openSelectedScreenLink) { screenLinksSheet }
            .sheet(isPresented: $showCheckpoints) {
                if let session {
                    SessionCheckpointSheet(sessionID: session.id, hostID: session.hostID, directory: session.directory)
                        .environment(\.moshiPalette, palette)
                        .tint(palette.link)
                }
            }
            .sheet(isPresented: $showGuestShare) {
                GuestShareSheet(
                    store: guestLinksStore,
                    threadTitle: session?.name ?? "会话"
                )
                .environment(\.moshiPalette, palette)
                .tint(palette.link)
                .presentationDragIndicator(.visible)
            }
            .sheet(isPresented: $showHandoff) {
                if let session {
                    SessionHandoffSheet(sessionID: session.id)
                        .environment(\.moshiPalette, palette)
                        .tint(palette.link)
                }
            }
            .sheet(isPresented: $showProjectScripts, onDismiss: stageSelectedProjectCommand) { projectScriptsSheet }
            .sheet(isPresented: $showArtifacts) {
                if let session {
                    ArtifactsAndNotesSheet(
                        sessionID: session.id,
                        hostID: session.hostID,
                        projectPath: session.directory,
                        transcriptEntries: agent.transcript.entries,
                        onJumpToMessage: jumpToArtifactMessage
                    )
                    .environment(\.moshiPalette, palette)
                    .tint(palette.link)
                }
            }
            .sheet(isPresented: $showKeys) {
                NavigationStack { TerminalShortcutSettings().toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { showKeys = false } } } }
            }
    }

    private func workspaceSheet(_ tool: WorkspaceTool) -> some View {
        NavigationStack {
            Group {
                if let session {
                    workspaceDestination(tool, session: session)
                } else {
                    ContentUnavailableView("会话已关闭", systemImage: "terminal")
                }
            }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("完成") { presentedTool = nil } } }
        }
    }

    private var screenLinksSheet: some View {
        NavigationStack {
            Group {
                if screenLinks.isEmpty {
                    ContentUnavailableView("当前屏幕没有文档或链接", systemImage: "link")
                } else {
                    List(screenLinks, id: \.self) { link in
                        Button {
                            selectedScreenLink = link
                            showScreenLinks = false
                        } label: {
                            switch link {
                            case .file(let path, let line):
                                Label(path + (line.map { ":\($0)" } ?? ""), systemImage: "doc.text")
                            case .url(let url):
                                Label(url.absoluteString, systemImage: "globe")
                            }
                        }
                    }
                }
            }
            .navigationTitle("屏幕文档与链接")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { showScreenLinks = false } } }
        }
    }

    private func openSelectedScreenLink() {
        if let selectedScreenLink { model.openLink(selectedScreenLink) }
        selectedScreenLink = nil
    }

    @ViewBuilder private var projectScriptsSheet: some View {
        if let session {
            ProjectScriptsSheet(
                hostID: session.hostID,
                directory: session.directory,
                sessionName: session.name,
                lastError: agent.error ?? "",
                onRunInTerminal: { selectedProjectCommand = projectCommand($0) },
                onInsertPrompt: chatAvailable ? { insertWorkflowPrompt($0) } : nil
            )
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
        }
    }

    var body: some View {
        terminalWithSheets
            .confirmationDialog("替换未发送的终端草稿？", isPresented: $confirmReplaceTerminalDraft, titleVisibility: .visible) {
                Button("替换草稿") {
                    if let command = replacementProjectCommand { fillTerminalDraft(command) }
                    replacementProjectCommand = nil
                }
                Button("取消", role: .cancel) { replacementProjectCommand = nil }
            }
            .onAppear {
                activateWarmSession()
                directInput = model.scratch.directInput
            }
            .onChange(of: warmScopeKey) { _, _ in
                activateWarmSession()
            }
            .onChange(of: store.preferences.resolvedTerminalPredictiveEcho, initial: true) { _, enabled in
                model.predictiveEchoEnabled = enabled
            }
            .onChange(of: store.capabilities.contains("mobile:terminal-stream"), initial: true) { _, supported in
                model.prefersBinaryStream = supported || store.capabilities.isEmpty
            }
            .onDisappear {
                model.scratch.keepPresentation(chatDraft: chatDraft, directInput: directInput)
                model.onOpenDetectedFile = nil
                model.onOpenDetectedURL = nil
                model.fontSizeChanged = nil
                model.onRendered = nil
                holdRelease?.cancel()
                holdRelease = nil
                keyboardHold = nil
                simulator.stop()
                WarmSessionPool.shared.deactivate(terminal: model)
            }
            .task(id: ObjectIdentifier(model.scratch)) {
                await model.scratch.restore()
                if let command = initialProjectCommand, !Task.isCancelled {
                    initialProjectCommand = nil
                    stageProjectCommand(projectCommand(command))
                }
            }
            .onChange(of: scenePhase) { _, phase in if phase != .active { simulator.stop() } }
            .onChange(of: store.macClient.map(ObjectIdentifier.init)) { _, _ in
                simulator.macChanged()
            }
            .onChange(of: conversationScope) { old, new in
                if old?.session != new?.session || old?.transcriptIdentity != nil {
                    simulator.macChanged()
                    showAttachments = false
                    showImages = false
                }
                bindScratch()
            }
            .onChange(of: simulator.layout) { previous, current in
                if current == .expanded {
                    model.view?.resignFirstResponder()
                    model.draftFocused = false
                }
                let hasPendingDraft = !simulator.queuedAnnotations.isEmpty || !chatAttachments.isEmpty
                    || !chatDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                if chatAvailable, current == .split || (previous == .expanded && current != .expanded && hasPendingDraft) {
                    showChatOverride = true
                }
            }
            .onChange(of: simulator.bridgeFailure) { _, error in if let error { simulator.fail(error) } }
            .onChange(of: store.preferences.resolvedDefaultSessionView) { _, _ in showChatOverride = nil }
            .onChange(of: chatAvailable) { _, available in
                if !available {
                    showChatOverride = nil
                    if simulator.layout == .split { simulator.setLayout(.pip) }
                }
            }
            .onChange(of: agent.error) { _, error in
                // Plain tmux panes with no active Agent should fall back to Ghostty instead of stranding the user in an empty chat.
                if error != nil, !isSplitCockpitActive, showChat, showChatOverride == nil,
                   agent.transcript.identity.isEmpty, agent.transcript.entries.isEmpty {
                    withAnimation(.snappy) { showChatOverride = false }
                }
            }
            .onChange(of: chatRenderingVisible, initial: true) { _, showing in
                if showing { hasShownChat = true }
                WarmSessionPool.shared.setChatVisible(showing, terminal: model)
            }
            .onChange(of: terminalRenderingVisible) { _, visible in
                if visible {
                    model.syncSize()
                } else {
                    model.view?.resignFirstResponder()
                    model.draftFocused = false
                    holdRelease?.cancel()
                    holdRelease = nil
                    keyboardHold = nil
                }
            }
            .onChange(of: agent.refresh) { _, _ in
                agent.wake()
            }
    }

    private var sessionContent: some View {
        AdaptiveSplitSessionView(
            session: session,
            transcriptEntries: agent.transcript.entries,
            split: isSplitCockpitActive,
            chatVisible: chatRenderingVisible,
            terminalVisible: terminalPaneVisible,
            rightPaneVisible: $splitRightPaneVisible,
            selectedPane: $splitSelectedPane,
            splitRatio: $splitRatio,
            onResizeEnded: { model.syncSize() },
            onUploadPreviewScreenshot: { await uploadPreviewScreenshot($0, pageURL: $1) },
            onJumpToMessage: jumpToArtifactMessage,
            chatPane: {
                if chatAvailable && (chatRenderingVisible || hasShownChat), model.scratch.matches(conversationScope) {
                    SessionChatView(
                        sessionID: sessionID, embedded: true,
                        interrupt: model.connected ? { model.sendKey(.escape) } : nil,
                        visible: chatRenderingVisible, agent: agent, simulator: simulator, embeddedScratch: model.scratch,
                        attachmentBinding: scratchBinding.chatAttachments, continuousVoiceToggleSignal: continuousVoiceToggleSignal,
                        handledContinuousVoiceSignal: $handledContinuousVoiceSignal,
                        composerHeightChanged: { chatComposerHeight = $0 }, initialMessageID: messageID,
                        externalMessageID: $artifactMessageID, returnToTerminal: returnToTerminal
                    ).id(conversationScope)
                }
            },
            terminalPane: { terminal }
        )
    }

    private func returnToTerminal() {
        withAnimation(.snappy) {
            if isSplitCockpitActive {
                splitSelectedPane = .terminal
                splitRightPaneVisible = true
                SplitWorkspaceLayoutPrefs.saveSelectedPane(.terminal)
                SplitWorkspaceLayoutPrefs.saveRightPaneVisible(true)
            } else {
                if simulator.layout == .split { simulator.setLayout(.pip) }
                showChatOverride = false
            }
        }
    }

    private func jumpToArtifactMessage(_ id: String) {
        showChatOverride = true
        artifactMessageID = id
    }

    private func insertWorkflowPrompt(_ prompt: String) {
        let scratch = model.scratch
        let generation = store.connectionGeneration
        guard let scope = conversationScope, scratch.matches(scope), scope.isAgent, !agent.showingCachedPreview else {
            model.draftError = "请等待会话身份确认后再插入工作流。"
            return
        }
        Task {
            let loaded = await scratch.restoreChat()
            guard generation == store.connectionGeneration, scope == conversationScope, scratch === model.scratch else { return }
            guard loaded else { model.draftError = "无法读取聊天草稿，请稍后重试。"; return }
            scratch.appendChat(prompt)
            withAnimation(.snappy) { showChatOverride = true }
        }
    }

    private func openLaunchedThread(id: String, error: String?) {
        launchedThread = (id, error)
        presentedTool = nil
    }

    private func openPendingLaunchedThread() {
        guard let launchedThread else { return }
        self.launchedThread = nil
        MoshiDeepLinkRouter.shared.enqueueLaunchedSession(id: launchedThread.id, launchError: launchedThread.error)
    }

    private func stageSelectedProjectCommand() {
        guard let command = selectedProjectCommand else { return }
        selectedProjectCommand = nil
        stageProjectCommand(command)
    }

    private func projectCommand(_ text: String) -> ProjectCommand {
        .init(text: text, target: model.draftTarget(scope: conversationScope, connection: store.connectionGeneration))
    }

    private func stageProjectCommand(_ command: ProjectCommand) {
        guard command.target.matches(model, scope: conversationScope, connection: store.connectionGeneration) else {
            model.inputNotice = "会话或草稿已变化，请重新选择脚本。"
            return
        }
        guard !model.hasDraft || (model.draft == command.text && model.images.isEmpty) else {
            replacementProjectCommand = command
            confirmReplaceTerminalDraft = true
            return
        }
        fillTerminalDraft(command)
    }

    private func fillTerminalDraft(_ command: ProjectCommand) {
        guard model.replaceDraft(with: command.text, target: command.target,
                                 scope: conversationScope, connection: store.connectionGeneration) else {
            model.inputNotice = "会话或草稿已变化，请重新选择脚本。"
            return
        }
        returnToTerminal()
        directInput = false
        model.draftFocused = true
    }

    private var sessionHeader: some View {
        let activity = AgentActivity(session?.state)
        let host = store.host(session?.hostID)?.name ?? session?.hostID ?? "主机"
        let connectionColor: Color = switch model.connectionState {
        case .connected: palette.okDot
        case .resyncing: palette.working
        case .connecting, .reconnecting: palette.faint
        case .failed: palette.bad
        case .exited: palette.secondary
        }
        let isLive: Bool = if case .connected = model.connectionState { true } else { false }
        let trailingButtons = 1
            + (simulator.isActive ? 1 : 0)
            + (isSplitCockpitActive ? 1 : 0)
            + (chatAvailable && !isSplitCockpitActive && !simulatorExpanded ? 1 : 0)
        let containerWidth = viewportWidth > 0 ? viewportWidth : HoldToTalkButton.screenSize.width
        return SessionTitleView(
            name: session.map { SessionTitleStore.shared.resolvedTitle(for: $0) } ?? "终端",
            subtitle: switcher?.subtitle ?? host,
            dot: isLive && activity != .unknown ? activity.color(palette) : connectionColor,
            currentID: sessionID,
            switcher: switcher,
            maxWidth: SessionTitleView.maxTitleWidth(containerWidth: containerWidth, trailingButtonCount: trailingButtons)
        )
    }

    /// Everything that used to be a sheet of tools, one tap away.
    @ViewBuilder private var sessionMenu: some View {
        let previewEnabled = store.capabilities.contains("mobile:preview")
        let liveScreenEnabled = previewEnabled || store.capabilities.contains("mobile:simulator-direct")
        Section {
            Button("Git 变更与 PR", systemImage: "arrow.triangle.branch") { openTool(.git) }
            Button("文件", systemImage: "folder") { openTool(.files) }
            Button("查看屏幕文档与链接", systemImage: "link") {
                model.view?.resignFirstResponder()
                screenLinks = model.view?.viewportLinks() ?? []
                showScreenLinks = true
            }
            .disabled(!terminalPaneVisible)
            if chatAvailable, !simulatorExpanded {
                Button("免提连续语音（蓝牙耳机）", systemImage: "airpodspro") {
                    if !showChat {
                        withAnimation(.snappy) { showChatOverride = true }
                    }
                    continuousVoiceToggleSignal &+= 1
                }
            }
            if store.capabilities.contains("remote-git:worktrees") {
                Button("Worktree 管理", systemImage: "folder.badge.plus") { openTool(.worktrees) }
            }
            if store.capabilities.contains("remote-mcp:list") {
                Button("MCP 服务", systemImage: "puzzlepiece.extension") { openTool(.mcp) }
            }
            Button("会话时间线", systemImage: "clock.arrow.trianglehead.counterclockwise.rotate.90") { openTool(.timeline) }
            if SessionCheckpointClient.isSupported(store) {
                Button("快照与回滚", systemImage: "clock.arrow.circlepath") {
                    model.view?.resignFirstResponder()
                    showCheckpoints = true
                }
            }
            if store.isRemote {
                Button("访客分享链接", systemImage: "person.2.badge.plus") {
                    model.view?.resignFirstResponder()
                    guestLinksStore.configure(threadId: sessionID, macClient: store.macClient)
                    showGuestShare = true
                }
            }
            Button(chatAvailable ? "工作流与项目脚本" : "项目脚本", systemImage: "bolt.badge.clock") {
                model.view?.resignFirstResponder()
                showProjectScripts = true
            }
            Button("产出物与笔记", systemImage: "doc.richtext") {
                model.view?.resignFirstResponder()
                showArtifacts = true
            }
            if SessionHandoffClient.supportsHandoff(store) {
                Button("压缩交接新会话", systemImage: "arrow.right.circle") {
                    model.view?.resignFirstResponder()
                    showHandoff = true
                }
            }
            if RemoteGitActionsClient.canBrowseHistory(store: store) {
                Button("历史会话 (Resume / Fork)", systemImage: "clock.arrow.circlepath") { openTool(.history) }
            }
            if RemoteGitActionsClient.canFork(store: store) {
                Button("分叉当前会话", systemImage: "arrow.branch") {
                    Task {
                        if let res = try? await RemoteGitActionsClient.forkSession(store: store, sessionID: sessionID),
                           !res.sessionID.isEmpty {
                            await store.refreshRemote()
                            MoshiDeepLinkRouter.shared.enqueue(.session(id: res.sessionID))
                        }
                    }
                }
            }
            Button("网页预览", systemImage: "globe") { openTool(.web) }.disabled(!previewEnabled)
            Button("实时画面", systemImage: "macwindow.on.rectangle") { openTool(.simulator) }.disabled(!liveScreenEnabled)
        }
        Section {
            Button(showQuickCommands ? "隐藏终端快捷命令" : "显示终端快捷命令", systemImage: "bolt.horizontal") {
                withAnimation(.snappy) { showQuickCommands.toggle() }
            }
            Button("单行快速复制输出", systemImage: "doc.on.doc") { showCopyLines = true }
            Button("回到最新输出", systemImage: "arrow.down.to.line") { model.prepareForInput() }
            Button("重新连接", systemImage: "arrow.clockwise") { reconnectSession() }
            if chatAvailable, showChatOverride == false, store.preferences.resolvedDefaultSessionView == .chat {
                Button("返回聊天模式", systemImage: "bubble.left") {
                    withAnimation(.snappy) { showChatOverride = nil }
                }
            }
        }
        Section {
            if let openLocation = switcher?.openLocation {
                Button(switcher?.locationTitle ?? "所在 Worktree", systemImage: "arrow.triangle.branch", action: openLocation)
            }
            Button("会话与终端设置", systemImage: "textformat.size") { openTool(.settings) }
        }
    }

    private func openTool(_ tool: WorkspaceTool) {
        model.view?.resignFirstResponder()
        if tool == .simulator {
            guard scenePhase == .active else { return }
            model.draftFocused = false
            simulator.activate(store: store)
        } else {
            presentedTool = tool
        }
    }

    @ViewBuilder private func workspaceDestination(_ tool: WorkspaceTool, session: TerminalSession) -> some View {
        switch tool {
        case .git:
            RemoteGitView(hostID: session.hostID, initialPath: session.directory, onOpenThread: openLaunchedThread)
                .onAppear {
                    DiffReviewBridge.shared.bindSession(id: session.id, hostID: session.hostID, directory: session.directory)
                }
        case .files: RemoteFilesView(hostID: session.hostID, initialPath: session.directory, onOpenThread: openLaunchedThread)
        case .history:
            AgentHistoryView(hostID: session.hostID, directory: session.directory) { newSessionID in
                MoshiDeepLinkRouter.shared.enqueue(.session(id: newSessionID))
            }
        case .web:
            HostPreviewView(
                initialHostID: session.hostID,
                projectPath: session.directory
            ) { pngData, pageURL in
                await uploadPreviewScreenshot(pngData, pageURL: pageURL)
            }
        case .simulator: EmptyView()
        case .settings: SessionModeSettingsView()
        case .worktrees:
            WorktreeManagerSheet(hostID: session.hostID, repoPath: session.directory) { newPath, _, _, launchedSessionID in
                if let launchedSessionID {
                    presentedTool = nil
                    MoshiDeepLinkRouter.shared.enqueue(.session(id: launchedSessionID))
                } else {
                    MoshiDeepLinkRouter.shared.enqueue(.newTask(hostID: session.hostID, worktreePath: newPath, prompt: nil))
                }
            }
        case .mcp:
            let local = store.snapshot.hosts.first { $0.id == session.hostID }?.isLocal == true
            MCPServersView(projectPath: local ? session.directory : nil)
        case .timeline:
            SessionTimelineSheet(
                transcript: agent.transcript,
                hostID: session.hostID,
                sessionDirectory: session.directory,
                onJumpToMessage: { _ in
                    if chatAvailable { showChatOverride = true }
                },
                onOpenFile: { path in
                    openedFile = .init(hostID: session.hostID, path: path, workingDirectory: session.directory)
                }
            )
        }
    }

    /// The prompt floating over the terminal: one the Mac can answer, until the user puts it away.
    private var floatingApproval: JSONValue? {
        guard !chatRenderingVisible, let approval = agent.answerableApproval, approval["canAnswer"].bool,
              AgentSessionModel.promptIdentifier(approval) != dismissedPrompt else { return nil }
        return approval
    }

    private var terminalViewport: some View {
        GeometryReader { geometry in
            let height = max(geometry.size.height, keyboardHold ?? 0)
            let lift = min(height - geometry.size.height, max(0, contentBottom - geometry.size.height))
            NativeTerminal(model: model, font: store.preferences.terminalFont, size: store.preferences.terminalSize,
                           foreground: UIColor(palette.terminalText), background: UIColor(palette.terminalBackground), directInput: directInput,
                           height: keyboardHold == nil ? nil : height, lift: lift,
                           renderingVisible: terminalRenderingVisible)
                .id(ObjectIdentifier(model))
                .frame(width: geometry.size.width, height: geometry.size.height)
                .clipped()
                .overlay(alignment: .bottomLeading) {
                    if let preview = model.cachedPreviewText {
                        // Never fade through a partially replayed grid when the
                        // surrounding connection status animates.
                        ZStack {
                            palette.terminalBackground
                            if !preview.isEmpty {
                                ScrollView(.vertical, showsIndicators: false) {
                                    Text(preview)
                                        .font(.system(size: CGFloat(store.preferences.terminalSize), design: .monospaced))
                                        .foregroundStyle(palette.terminalText)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 6)
                                }
                                .defaultScrollAnchor(.bottom)
                                .accessibilityIdentifier("terminal.cachedPreview")
                            }
                        }
                        .frame(width: geometry.size.width, height: geometry.size.height)
                        .allowsHitTesting(false)
                        .transition(.identity)
                    }
                }
                .onAppear { terminalSize = geometry.size }
                .onChange(of: geometry.size) { old, new in
                    terminalSize = new
                    if old.width != new.width {
                        keyboardHold = nil
                    } else if let hold = keyboardHold, new.height > hold {
                        // The direct-input layout can reclaim space from the draft composer.
                        keyboardHold = new.height
                    } else if old.height != new.height {
                        // The clip edge can move without a new Ghostty render.
                        scheduleMeasure()
                    }
                }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            guard terminalRenderingVisible else { return }
            holdRelease?.cancel()
            holdRelease = nil
            if keyboardHold == nil, terminalSize.height > 0 { keyboardHold = terminalSize.height }
            measureContent()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidHideNotification)) { note in
            guard terminalRenderingVisible else { return }
            // The hardware keyboard's accessory bar can stay onscreen after a hide notification.
            if let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect,
               let screen = model.view?.window?.screen, frame.intersects(screen.bounds) { return }
            // Switching the responder between the draft and terminal briefly hides the keyboard.
            holdRelease?.cancel()
            holdRelease = Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(350))
                guard !Task.isCancelled else { return }
                keyboardHold = nil
                holdRelease = nil
            }
        }
    }

    private var terminal: some View {
        let isConnected: Bool = if case .connected = model.connectionState { true } else { false }
        let isResyncing: Bool = if case .resyncing = model.connectionState { true } else { false }
        let isConnecting: Bool = if case .connecting = model.connectionState { true } else { false }
        let isReconnecting: Bool = if case .reconnecting = model.connectionState { true } else { false }
        let fatalError: String? = if case .failed(let message) = model.connectionState { message } else { nil }
        let reconnectReason: String? = isReconnecting ? model.lastFailureMessage : nil
        let pillStatus: String = switch model.connectionState {
        case .connecting: "正在连接"
        case .resyncing: "正在同步终端画面…"
        case .reconnecting(let delay): "连接中断，\(delay) 秒后重连"
        case .failed: "连接已断开"
        case .exited(let code): "终端已退出（\(code)）"
        case .connected: model.status
        }

        let showStatusPill = !isConnected && (!isConnecting || showConnectingPill)

        return VStack(spacing: 0) {
            if !showStatusPill {
                // Connected (or within the brief connecting grace period) needs no floating pill; keep VoiceOver/test status readable.
                Color.clear.frame(height: 0).accessibilityElement().accessibilityLabel(isConnected ? model.status : pillStatus)
                    .accessibilityAddTraits(.isStaticText).accessibilityIdentifier("terminal.status")
            }
            if let error = fatalError { ErrorText(text: error).padding(.horizontal) }
            if queueFailed && chatAvailable && !chatRenderingVisible {
                Button("排队消息未送达，到聊天中处理", systemImage: "exclamationmark.bubble") { withAnimation(.snappy) { showChatOverride = true } }
                    .font(.caption).foregroundStyle(palette.bad).padding(.horizontal).accessibilityIdentifier("terminal.queueFailed")
            }
            terminalViewport
                .overlay(alignment: .top) {
                    // Floats over the terminal, so connecting never changes its size and the PTY is not resized.
                    if showStatusPill {
                        VStack(spacing: 4) {
                            HStack(spacing: 10) {
                                if isConnecting || isResyncing {
                                    ProgressView().controlSize(.mini).tint(palette.floatingSecondary)
                                }
                                Text(pillStatus).font(.footnote).foregroundStyle(palette.floatingSecondary).lineLimit(2)
                                    .accessibilityIdentifier("terminal.status")
                                if !isResyncing {
                                    Button { reconnectSession() } label: {
                                        Label("重连", systemImage: "arrow.clockwise").labelStyle(.titleAndIcon).lineLimit(1).fixedSize()
                                    }
                                    .buttonStyle(.plain).font(.footnote.weight(.semibold))
                                    .foregroundStyle(palette.floatingText).accessibilityIdentifier("terminal.reconnect")
                                }
                            }
                            if let reconnectReason, !reconnectReason.isEmpty {
                                Text(reconnectReason)
                                    .font(.caption2)
                                    .foregroundStyle(palette.floatingSecondary.opacity(0.9))
                                    .lineLimit(2)
                                    .multilineTextAlignment(.center)
                            }
                        }
                        .padding(.horizontal, 14).padding(.vertical, reconnectReason == nil ? 0 : 6).frame(minHeight: 34)
                        .fixedSize(horizontal: false, vertical: true)
                        .background(palette.floatingCard, in: RoundedRectangle(cornerRadius: 17, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 17, style: .continuous).strokeBorder(palette.floatingLine, lineWidth: 0.5))
                        .padding(.horizontal, 12)
                        .padding(.top, 8)
                        .transition(.opacity)
                    }
                }
                .animation(.easeOut(duration: 0.2), value: showStatusPill)
                .task(id: isConnecting) {
                    if !isConnecting {
                        showConnectingPill = false
                        return
                    }
                    showConnectingPill = false
                    try? await Task.sleep(for: .milliseconds(350))
                    if !Task.isCancelled, case .connecting = model.connectionState {
                        showConnectingPill = true
                    }
                }
                .overlay(alignment: .bottom) {
                    // The same prompt the chat shows, answered without leaving the terminal. Only one the
                    // Mac can answer floats here: any other (a multiple-choice question, say) is drawn by
                    // the Agent at the bottom of the terminal, and a card with no buttons would hide it.
                    if let approval = floatingApproval {
                        Group {
                            if store.claudeStyle {
                                ClaudeTUIApprovalBox(
                                    approval: approval, deciding: agent.deciding, error: agent.approvalError,
                                    decide: { allow in Task { await agent.decide(allow, store: store, sessionID: sessionID) } },
                                    selectOption: { id, label in Task { await agent.decide(true, option: (id, label), store: store, sessionID: sessionID) } },
                                    answerChoice: { ids in Task { await agent.answerChoice(ids, store: store, sessionID: sessionID) } },
                                    answerQuestions: { answers in Task { await agent.answerQuestions(answers, store: store, sessionID: sessionID) } },
                                    dismiss: { dismissedPrompt = AgentSessionModel.promptIdentifier(approval) }
                                )
                            } else {
                                AgentApprovalCard(
                                    approval: approval, deciding: agent.deciding, error: agent.approvalError,
                                    decide: { allow in Task { await agent.decide(allow, store: store, sessionID: sessionID) } },
                                    selectOption: { id, label in Task { await agent.decide(true, option: (id, label), store: store, sessionID: sessionID) } },
                                    answerChoice: { ids in Task { await agent.answerChoice(ids, store: store, sessionID: sessionID) } },
                                    answerQuestions: { answers in Task { await agent.answerQuestions(answers, store: store, sessionID: sessionID) } },
                                    returnToTerminal: nil, overTerminal: true,
                                    dismiss: { dismissedPrompt = AgentSessionModel.promptIdentifier(approval) }
                                )
                            }
                        }
                            .padding(.horizontal, 10).padding(.bottom, 8)
                            .transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                }
                .animation(.snappy, value: floatingApproval != nil)
                .overlay(alignment: .bottomTrailing) {
                    if canUpload, !chatRenderingVisible, floatingApproval == nil {
                        if uploadingImage {
                            Label("正在上传图片…", systemImage: "arrow.up.circle").font(.caption).padding(.horizontal, 10).padding(.vertical, 6)
                                .background(.ultraThinMaterial, in: Capsule()).padding(10)
                        } else if let asset = photos.suggestion {
                            RecentPhotoSuggestion(asset: asset, pick: { photos.dismissSuggestion(); attachImage { try await RecentPhotos.file(for: asset) } },
                                                  dismiss: { photos.dismissSuggestion() })
                                .padding(.trailing, 6).padding(.bottom, 10)
                                .transition(.move(edge: .trailing).combined(with: .opacity))
                        }
                    }
                }
                .animation(.snappy, value: photos.suggestion?.localIdentifier)
            if let notice = model.inputNotice {
                HStack {
                    Text(notice).font(.caption).foregroundStyle(palette.bad)
                    Spacer()
                    Button("知道了") { model.inputNotice = nil }.font(.caption)
                }.padding(.horizontal, 12).padding(.vertical, 4)
            }
            if showQuickCommands {
                TerminalQuickCommandsBar(
                    onRunCommand: { [model] cmd in
                        let text = cmd.appendNewline ? cmd.command + "\r" : cmd.command
                        if let write = model.send(text) {
                            let delivered = await write.value
                            if !delivered {
                                model.inputNotice = "“\(cmd.label)”未确认送达。请检查终端内容后再决定是否重发。"
                            }
                            return delivered
                        }
                        // Never queue control sequences, append a return, or overwrite a draft.
                        if model.draft.isEmpty, model.images.isEmpty, !model.isSendingDraft,
                           !cmd.command.isEmpty, cmd.command.rangeOfCharacter(from: .controlCharacters) == nil {
                            model.draft = cmd.command
                            directInput = false
                            model.inputNotice = "终端未连接，快捷命令已放入草稿。请在重连后确认发送。"
                        } else {
                            model.inputNotice = "终端未连接，“\(cmd.label)”未发送。请在重连后手动重试。"
                        }
                        return false
                    },
                    onOpenCopyMode: { showCopyLines = true }
                )
            }
            if let scope = conversationScope, model.scratch.matches(scope), let client = store.macClient {
                LegacyDraftRecovery(keys: [.scoped(.terminal, scope.session),
                                           .sessionTerminal(sessionID: "\(client.credentials.fingerprint)|\(sessionID)"),
                                           .sessionTerminal(sessionID: sessionID)],
                                    destination: .scoped(.terminal, scope), text: scratchBinding.text)
            }
            TerminalInputBar(model: model, directInput: $directInput, currentScope: { conversationScope },
                             voiceNames: [store.session(sessionID)?.name, store.session(sessionID).flatMap { store.host($0.hostID)?.name }].compactMap { $0 },
                             attach: canUpload ? { showAttachments = true } : nil,
                             addImage: canUpload ? { showImages = true } : nil,
                             editKeys: { showKeys = true }, hidesKeys: floatingApproval != nil)
                .id(ObjectIdentifier(model.scratch))
                .disabled(!model.scratch.matches(conversationScope))
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { terminalComposerHeight = $0 }
        }.background(palette.terminalBackground).foregroundStyle(palette.terminalText)
            .sheet(isPresented: $showAttachments) {
                NavigationStack { TerminalAttachmentView(sessionID: sessionID, insertsPathInTerminal: true,
                    scope: conversationScope, isCurrent: { $0 == conversationScope }) { attachment in
                    model.draft += (model.draft.isEmpty ? "" : " ") + attachment.quotedPath
                    directInput = false; showAttachments = false; model.draftFocused = true
                } }
            }
            .sheet(isPresented: $showImages) {
                NavigationStack {
                    RecentPhotoSheet(photos: photos, pick: { asset in photos.markUsed(asset); attachImage { try await RecentPhotos.file(for: asset) } },
                                     pickFile: { file in attachImage { file } })
                }.presentationDetents([.medium, .large])
            }
            .sheet(isPresented: $showCopyLines) {
                TerminalCopyLinesSheet(rawOutput: model.recentOutput)
                    .environment(\.moshiPalette, palette)
                    .tint(palette.link)
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active {
                    NotificationDismissalLedger.shared.activeSessionID = sessionID
                    model.syncSize()
                } else if NotificationDismissalLedger.shared.activeSessionID == sessionID {
                    NotificationDismissalLedger.shared.activeSessionID = nil
                }
            }
            .onAppear { NotificationDismissalLedger.shared.activeSessionID = sessionID }
            .onDisappear {
                if NotificationDismissalLedger.shared.activeSessionID == sessionID {
                    NotificationDismissalLedger.shared.activeSessionID = nil
                }
            }
            .task(id: scenePhase) { if scenePhase == .active { await photos.refreshSuggestion() } }
            .task { await photos.watchScreenshots() }
            .onChange(of: VoiceNetwork.shared.changes) { WarmSessionPool.shared.handleNetworkChange(for: model) }
    }

    private func uploadPreviewScreenshot(_ pngData: Data, pageURL: String) async -> String? {
        guard let scope = conversationScope, !chatAvailable || scope.isAgent else { return "请等待会话身份确认后重试。" }
        let connection = store.connectionGeneration
        let fileName = "preview-\(Int(Date().timeIntervalSince1970)).png"
        guard let queued = await AttachmentUploadQueue.shared.enqueueImageData(pngData, fileName: fileName, scope: scope) else {
            return "无法保存截图到本地队列，请重试。"
        }
        func current() -> Bool { connection == store.connectionGeneration && scope == conversationScope }
        await AttachmentUploadQueue.shared.retry(id: queued.id, in: scope, isCurrent: current) { item, file in
            let remotePath = try await store.uploadQueuedFile(file, item: item, scope: scope, isCurrent: current)
            guard current(), AttachmentUploadQueue.shared.items.contains(where: { $0.id == item.id }) else { throw CancellationError() }
            let prompt = "请查看当前预览页面（\(pageURL)）的截图：\(remotePath)"
            if chatAvailable {
                let scratch = model.scratch
                guard scratch.matches(scope), await scratch.restoreChat(), current(), scratch === model.scratch,
                      AttachmentUploadQueue.shared.items.contains(where: { $0.id == item.id }) else { throw CancellationError() }
                scratch.appendChat(prompt, separator: "\n")
                showChatOverride = true
            } else {
                model.draft = model.draft.isEmpty ? prompt : "\(model.draft) \(prompt)"
            }
        }
        if let result = AttachmentUploadQueue.shared.items.first(where: { $0.id == queued.id }),
           result.status == .uploaded {
            return nil
        }
        let message = AttachmentUploadQueue.shared.items.first(where: { $0.id == queued.id })?.lastError
        return message.map { "截图上传失败：\($0)" } ?? "截图上传失败，请检查与 Mac 的连接。"
    }

    /// Uploads the image to the session's host and shows it above the draft.
    private func attachImage(_ load: @escaping @MainActor () async throws -> URL) {
        guard !uploadingImage, let scope = conversationScope else { return }
        uploadingImage = true; model.draftError = nil
        Task { @MainActor in
            defer { uploadingImage = false }
            do {
                let file = try await load()
                defer { Task { await TerminalAttachmentIO.shared.remove(file) } }
                let thumbnail = await TerminalAttachmentIO.shared.thumbnail(file, pixels: 162)
                let path = try await store.uploadToSessionHost(file, scope: scope) { scope == conversationScope }
                model.images.append(TerminalImage(path: path, thumbnail: thumbnail))
                directInput = false; model.draftFocused = true
            } catch { if scope == conversationScope { model.draftError = "图片没有上传：" + error.localizedDescription } }
        }
    }
}

/// An image already on the session's host, waiting to go out with the draft.
struct TerminalImage: Identifiable {
    let id = UUID()
    let path: String
    var thumbnail: UIImage?
}

/// What the title of a session screen offers: the sessions to jump to, and where this one lives.
struct SessionSwitcher {
    struct Group: Identifiable {
        let id: String
        /// `nil` for the sessions next to the current one; other groups name what they hold.
        let title: String?
        let sessions: [ResolvedSession]
    }
    /// "Aurora Dev · main", shown under the session's name.
    var subtitle: String
    var groups: [Group]
    var select: (String) -> Void
    var showAll: (() -> Void)?
    var locationTitle: String = "所在 Worktree"
    var openLocation: (() -> Void)?

    func nextSibling(after current: String) -> String? {
        guard let siblings = groups.first(where: { $0.id == "near" })?.sessions, siblings.count > 1,
              let index = siblings.firstIndex(where: { $0.id == current }) else { return nil }
        return siblings[(index + 1) % siblings.count].id
    }
}

/// One line of title: the session, where it runs, and a dot for its state. Tapping it
/// lists the other sessions to jump to.
struct SessionTitleView: View {
    let name: String
    let subtitle: String
    let dot: Color
    let currentID: String
    let switcher: SessionSwitcher?
    var maxWidth: CGFloat? = nil
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    /// Computes a symmetric width budget for centered `.principal` navigation bar titles
    /// so long labels truncate with `…` instead of overlapping leading/trailing buttons.
    static func maxTitleWidth(
        containerWidth: CGFloat,
        trailingButtonCount: Int,
        leadingButtonCount: Int = 1
    ) -> CGFloat {
        let safeWidth = containerWidth > 0 ? containerWidth : 390
        let leadingReserve = CGFloat(max(1, leadingButtonCount)) * 44 + 16
        let trailingReserve = CGFloat(max(1, trailingButtonCount)) * 40 + 20
        let sideReserve = max(leadingReserve, trailingReserve)
        return min(440, max(0, safeWidth - sideReserve * 2))
    }

    private var resolvedMaxWidth: CGFloat {
        maxWidth ?? Self.maxTitleWidth(containerWidth: HoldToTalkButton.screenSize.width, trailingButtonCount: 2)
    }

    var body: some View {
        Group {
            if let switcher, !switcher.groups.isEmpty || switcher.showAll != nil {
                Menu { items(switcher) } label: { label(showsChevron: true) }
                    .accessibilityLabel("切换会话，当前 \(name)，\(subtitle)")
                    .accessibilityIdentifier("terminal.switcher")
            } else {
                label(showsChevron: false)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("\(name)，\(subtitle)")
            }
        }
        .frame(minWidth: 0, maxWidth: resolvedMaxWidth)
        .clipped()
    }

    private func label(showsChevron: Bool) -> some View {
        VStack(spacing: 1) {
            HStack(spacing: 4) {
                Text(name)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                    .truncationMode(.tail)
                if showsChevron {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(palette.secondary)
                        .fixedSize()
                        .layoutPriority(1)
                        .accessibilityHidden(true)
                }
            }
            if typeSize < .accessibility2 {
                HStack(spacing: 5) {
                    Circle()
                        .fill(dot)
                        .frame(width: 6, height: 6)
                        .fixedSize()
                        .layoutPriority(1)
                        .accessibilityHidden(true)
                    Text(subtitle)
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
        }
        .frame(minWidth: 0, maxWidth: resolvedMaxWidth)
        .foregroundStyle(palette.ink)
        .contentShape(Rectangle())
    }

    @ViewBuilder private func items(_ switcher: SessionSwitcher) -> some View {
        ForEach(switcher.groups) { group in
            Section(group.title ?? "") {
                ForEach(group.sessions) { item in
                    Button {
                        guard item.id != currentID else { return }
                        Haptics.select()
                        switcher.select(item.id)
                    } label: {
                        Label(SessionTitleStore.shared.resolvedTitle(for: item.session), systemImage: item.id == currentID ? "checkmark" : item.column == .waiting ? "exclamationmark.circle" : item.column == .running ? "circle.dotted" : "terminal")
                        Text(group.title == nil ? item.column.statusLabel : "\(item.host?.name ?? "") · \(item.column.statusLabel)")
                    }
                    .accessibilityIdentifier("terminal.switcher.\(item.id)")
                }
            }
        }
        if let showAll = switcher.showAll {
            Section { Button("所有会话…", systemImage: "list.bullet", action: showAll) }
        }
    }
}

/// Shared by the warm model, a replacement model and any outstanding receipt.
/// Only presentation state is copied when leaving the screen.
@Observable @MainActor final class SessionScratch {
    /// Strong residency is bounded for recoverable drafts. A receipt, a
    /// failed save or an unpersisted attachment path always takes priority.
    @MainActor final class Pool {
        private let capacity: Int
        private let byteLimit: Int
        let drafts: DraftPersistenceHelper
        private var entries: [DraftKey: SessionScratch] = [:]
        private var recency: [DraftKey] = []
        private var trimming: Task<Void, Never>?
        private var pressure = false

        init(capacity: Int = 12, byteLimit: Int = 2 * 1024 * 1024, drafts: DraftPersistenceHelper = .shared) {
            self.capacity = capacity
            self.byteLimit = byteLimit
            self.drafts = drafts
        }

        private var textBytes: Int {
            entries.values.reduce(0) { $0 + $1.text.utf8.count + $1.chatDraft.utf8.count }
        }

        func session(_ scope: ConversationScope) -> SessionScratch {
            let key = DraftKey.scoped(.terminal, scope)
            let scratch = entries[key] ?? SessionScratch(key: key)
            scratch.pool = self
            entries[key] = scratch
            touch(key)
            return scratch
        }

        // A fresh read on the Mac can return a new checksum for the same Agent
        // while an older cursor is still active. Import text into the visible
        // editor for that durable address without rebinding attachments.
        func chatEditor(for scope: ConversationScope) -> SessionScratch {
            let key = DraftKey.scoped(.terminal, scope).persistenceKey
            return entries.first { $0.value.presented && $0.key.persistenceKey == key }?.value ?? session(scope)
        }

        fileprivate func touch(_ key: DraftKey) {
            guard entries[key] != nil else { return }
            recency.removeAll { $0 == key }
            recency.append(key)
            trim()
        }

        @discardableResult
        func trim(memoryWarning: Bool = false) -> Task<Void, Never>? {
            if memoryWarning {
                pressure = true
                for scratch in entries.values where !scratch.presented { scratch.dropThumbnails() }
            }
            guard trimming == nil, pressure || entries.count > capacity || textBytes > byteLimit else { return trimming }
            trimming = Task {
                defer { trimming = nil }
                // Capture revisions before suspension. An edit or activation
                // while disk is blocked must prevent this eviction.
                let candidates = recency.compactMap { key -> (DraftKey, Int)? in
                    guard let scratch = entries[key], scratch.canRelease else { return nil }
                    return (key, scratch.revision)
                }
                if !candidates.isEmpty { await drafts.flushAndWait() }
                let limit = pressure ? 0 : capacity
                pressure = false
                guard drafts.saveError == nil else { return }
                var bytes = textBytes
                for (key, revision) in candidates {
                    guard entries.count > limit || bytes > byteLimit else { break }
                    guard let scratch = entries[key], scratch.canRelease, scratch.revision == revision else { continue }
                    bytes -= scratch.text.utf8.count + scratch.chatDraft.utf8.count
                    entries[key] = nil
                    recency.removeAll { $0 == key }
                }
            }
            return trimming
        }
    }

    static let sharedPool = Pool()
    @ObservationIgnored private weak var pool: Pool?
    @ObservationIgnored private var revision = 0
    @ObservationIgnored var presented = false {
        didSet { if presented != oldValue { revision &+= 1; terminalRevision &+= 1 } }
    }
    private var canRelease: Bool {
        !presented && sendID == nil && chatSubmission == nil && !importingChat && error == nil && images.isEmpty && chatAttachments.isEmpty
            && !recordingVoice && pendingVoice.isEmpty
    }

    private func dropThumbnails() {
        for index in images.indices where images[index].thumbnail != nil { images[index].thumbnail = nil }
        for index in chatAttachments.indices where chatAttachments[index].thumbnail != nil {
            chatAttachments[index].thumbnail = nil
        }
    }
    private let key: DraftKey?
    private(set) var version = 0
    private(set) var terminalRevision = 0
    @ObservationIgnored var recordingVoice = false
    var pendingVoice = ""
    var sendID: UUID? {
        didSet {
            revision &+= 1
            if oldValue != nil { terminalRevision &+= 1 }
        }
    }
    var error: String?
    private var terminalText = ""
    private var loadedTerminalRevision: UInt64?
    var text: String {
        get { terminalText }
        set {
            guard terminalText != newValue else { return }
            applyTerminalText(newValue)
            if let key {
                drafts.save(newValue, for: key)
                loadedTerminalRevision = drafts.revision(for: key)
                pool?.touch(key)
            }
        }
    }

    private func applyTerminalText(_ value: String) {
        terminalText = value
        version &+= 1
        terminalRevision &+= 1
        revision &+= 1
    }

    func clearTerminalText(ifVersion submitted: Int) {
        guard version == submitted else { return }
        if let key, loadedTerminalRevision != drafts.revision(for: key) { return }
        text = ""
    }
    var images: [TerminalImage] = [] {
        didSet {
            guard !images.elementsEqual(oldValue, by: { $0.id == $1.id }) else { return }
            terminalRevision &+= 1
            revision &+= 1
        }
    }
    private var chatKey: DraftKey? {
        guard case let .scoped(.terminal, scope) = key else { return nil }
        return .scoped(.chat, scope)
    }
    private var drafts: DraftPersistenceHelper { pool?.drafts ?? .shared }
    private var chatText = ""
    private var loadedChatRevision: UInt64?
    private var importingChat = false
    private(set) var chatSubmission: DraftPersistenceHelper.ChatSubmission?
    var chatReady: Bool { loadedChatRevision != nil && !importingChat }

    var chatDraft: String {
        get { chatText }
        set {
            guard chatText != newValue, !importingChat else { return }
            chatText = newValue
            revision &+= 1
            if let key, let chatKey {
                drafts.save(newValue, for: chatKey)
                loadedChatRevision = drafts.revision(for: chatKey)
                pool?.touch(key)
            }
        }
    }

    @discardableResult
    func restoreChat() async -> Bool {
        guard let chatKey, !importingChat else { return false }
        let expected = drafts.revision(for: chatKey)
        if loadedChatRevision == expected { return true }
        let saved = await drafts.load(for: chatKey)
        guard !Task.isCancelled, !importingChat, drafts.saveError == nil else { return false }
        guard drafts.revision(for: chatKey) == expected else {
            return loadedChatRevision == drafts.revision(for: chatKey)
        }
        chatText = saved ?? ""
        loadedChatRevision = expected
        revision &+= 1
        return true
    }

    func appendChat(_ text: String, separator: String = "\n\n") {
        guard chatReady else { return }
        chatDraft = chatDraft.isEmpty ? text : chatDraft + separator + text
    }

    static func importChat(id: String, text: String, scope: ConversationScope) async throws {
        guard scope.isAgent else { throw MacError.disconnected }
        let scratch = sharedPool.chatEditor(for: scope)
        try await scratch.importChat(id: id, text: text)
    }

    func importChat(id: String, text: String) async throws {
        guard let chatKey, !importingChat else { throw MacError.server("请稍后重试导入。") }
        importingChat = true
        revision &+= 1
        defer { importingChat = false }
        try await drafts.importShare(id: id, text: text, images: [], for: chatKey)
        let expected = drafts.revision(for: chatKey)
        let saved = await drafts.load(for: chatKey)
        guard let saved, expected == drafts.revision(for: chatKey) else { throw MacError.server("草稿已变化，请核对后重试。") }
        chatText = saved
        loadedChatRevision = expected
    }

    func beginChatSend() -> DraftPersistenceHelper.ChatSubmission? {
        guard chatSubmission == nil, let chatKey, let loadedChatRevision, chatReady,
              let receipt = drafts.beginChatSubmission(for: chatKey, revision: loadedChatRevision) else { return nil }
        chatSubmission = receipt
        revision &+= 1
        return receipt
    }

    func finishChatSend(_ receipt: DraftPersistenceHelper.ChatSubmission, sent: Bool) {
        guard chatSubmission == receipt else { return }
        chatSubmission = nil
        revision &+= 1
        if drafts.finishChatSubmission(receipt, sent: sent) {
            chatText = ""
            loadedChatRevision = drafts.revision(for: receipt.key)
        }
        pool?.trim()
    }

    var chatAttachments: [SessionPendingAttachment] = []
    var directInput = false

    init(key: DraftKey? = nil) { self.key = key }

    func matches(_ scope: ConversationScope?) -> Bool {
        guard let scope else { return key == nil }
        return key == .scoped(.terminal, scope)
    }

    static func session(_ scope: ConversationScope) -> SessionScratch {
        sharedPool.session(scope)
    }

    func restore() async {
        await restoreChat()
        guard let key, sendID == nil else { return }
        let expected = drafts.revision(for: key)
        guard loadedTerminalRevision != expected else { return }
        let saved = await drafts.load(for: key)
        guard !Task.isCancelled, drafts.saveError == nil, sendID == nil,
              drafts.revision(for: key) == expected else { return }
        if terminalText != saved ?? "" { applyTerminalText(saved ?? "") }
        loadedTerminalRevision = expected
    }

    func keepPresentation(chatDraft: String, directInput: Bool) {
        self.chatDraft = chatDraft
        self.directInput = directInput
        presented = false
        pool?.trim()
    }
}
