import ImageIO
import MoshiCore
import PhotosUI
import SwiftUI

/// Scope all view state to a conversation and pairing. Direct peers can use
/// the same wire host ID and native transcript ID.
struct RemoteStructuredChatView: View {
    let sessionID: String
    @Environment(WorkspaceStore.self) private var store

    var body: some View {
        if let session = store.session(sessionID), let id = session.resolvedChatID, !id.isEmpty {
            let scope = ConversationScope(pairingKey: store.workspaceCacheKey, hostID: session.hostID, sessionID: sessionID)
            RemoteChatConversation(session: session, chatID: id, scope: scope, connection: store.connectionGeneration)
                .id(scope)
                .id(store.connectionGeneration)
        } else {
            ContentUnavailableView("聊天不可用", systemImage: "bubble.left", description: Text("请检查主机连接或刷新工作区。"))
        }
    }
}

/// The latest window may slide on every streamed response. Keep just the prefix
/// before its first common event and discard disconnected history on reset.
struct RemoteChatTimeline {
    private(set) var version: Int?
    private(set) var page: RemoteChatSnapshotPayload?
    private(set) var events: [DailyChatEvent] = []
    private(set) var hasEarlier = false

    mutating func update(_ response: RemoteChatSnapshotResponse) throws {
        if response.unchanged == true {
            guard version == response.version, page != nil else { throw MacError.invalidResponse }
            return
        }
        guard let next = response.snapshot else { throw MacError.invalidResponse }
        let first = next.events.first?.id
        if next.hasEarlier, let first, let overlap = events.firstIndex(where: { $0.id == first }), overlap > 0 {
            let ids = Set(next.events.map(\.id))
            events = events[..<overlap].filter { !ids.contains($0.id) } + next.events
        } else {
            events = next.events
            hasEarlier = next.hasEarlier
        }
        version = response.version
        page = next
    }

    mutating func prepend(_ earlier: RemoteChatSnapshotPayload, before cursor: String) {
        guard events.first?.id == cursor else { return }
        var seen = Set(events.map(\.id))
        let added = earlier.events.filter { seen.insert($0.id).inserted }
        events = added + events
        hasEarlier = earlier.hasEarlier && !added.isEmpty
    }

    static func pollDelay(for status: String?) -> Duration? {
        switch status {
        case "working", "starting": .milliseconds(1200)
        case "waiting": .seconds(4)
        default: nil
        }
    }
}

private struct RemoteChatConversation: View {
    let session: TerminalSession
    let chatID: String
    let scope: ConversationScope
    let connection: UUID
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.scenePhase) private var phase
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    @State private var timeline = RemoteChatTimeline()
    @State private var presentation = DailyChatPresentationCache()
    @State private var scroll = DailyChatScrollHUDState()
    @State private var command: ChatFeedScrollCommand?
    @State private var loading = DailyChatPageLoading()
    @State private var draft = DailyComposerDraft()
    @State private var stopGuard = ComposerStopGuard()
    @State private var pending: DailyPendingMessage?
    @State private var retry: DailyChatSubmission?
    @State private var height: CGFloat = 740
    @State private var acting = false
    @State private var fetchingError: String?
    @State private var actionError: String?
    @State private var answerError: String?
    @State private var renaming = false
    @State private var newTitle = ""
    @State private var deleting = false
    @State private var pickingPhotos = false
    @State private var importing = false
    @State private var agents: [RemoteChatAgentOption] = []
    @State private var loadingModels = false
    @State private var modelRefresh = 0
    @State private var lastModelRefresh = 0
    @State private var modelOwner: ObjectIdentifier?
    @State private var wakeup: AsyncStream<Void>.Continuation?
    @State private var waitingForDelivery = false

    private var page: RemoteChatSnapshotPayload? { timeline.page }
    private var running: Bool { page?.status == "working" || page?.status == "starting" }
    private var agent: String { page?.agent ?? session.agentType ?? "" }
    private var online: Bool { store.host(session.hostID)?.online == true && store.client(forHostID: session.hostID) != nil }
    private var current: Bool {
        connection == store.connectionGeneration && store.session(session.id)?.hostID == session.hostID &&
            store.session(session.id)?.resolvedChatID == chatID
    }
    private var canSend: Bool {
        guard let page, draft.scope == scope, online, !acting, !importing, page.cannotSend == nil,
              page.status != "unavailable", page.status != "waiting", page.prompt == nil,
              page.status != "stopped" || page.resumable == true else { return false }
        return draft.hasContent || !draft.images.isEmpty
    }

    private struct Source: Equatable {
        let owner: ObjectIdentifier?
        let instance: String?
        let online: Bool
    }

    private var source: Source {
        Source(owner: store.client(forHostID: session.hostID).map(ObjectIdentifier.init),
               instance: store.remoteInstanceID, online: online)
    }

    private struct PollKey: Equatable {
        let source: Source
        let phase: ScenePhase
    }

    private var revisions: [UInt64] {
        [store.workspaceRevision, store.inboxRevision, WorkInboxStore.shared.revision, store.remoteChatEventVersion]
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            feed
            if let pending { DailyPendingBubble(message: pending).id(pending.id) }
            if let page { dock(page) }
            composer
        }
        .background(palette.chatCanvas)
        .toolbar(.hidden, for: .navigationBar, .tabBar)
        .chatLinkPreviews(hostID: session.hostID, workingDirectory: session.directory)
        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { height = $0 }
        .onAppear {
            store.setActiveSession(session.id)
            if let created = store.takeRemoteChatCreation(for: session.id) {
                waitingForDelivery = created.deliveryPending == true
                if let error = created.sendError, !error.isEmpty {
                    actionError = "首条消息发送失败，已保留草稿。\(error)"
                }
            }
        }
        .onDisappear {
            if store.activeSessionID == session.id { store.setActiveSession(nil) }
        }
        .task(id: scope) {
            let record = await DraftPersistenceHelper.shared.loadRecord(for: .scoped(.daily, scope))
            if !Task.isCancelled, current, draft.scope != scope { draft.bind(scope, record: record) }
        }
        .task(id: PollKey(source: source, phase: phase)) { await poll() }
        .onChange(of: revisions) { _, _ in wakeup?.yield() }
        .task(id: "\(modelRefresh)-\(source.owner?.hashValue ?? 0)-\(online)") { await loadModels() }
        .onChange(of: lang) { _, _ in project() }
        .onChange(of: acting) { _, value in presentation.busy = value }
        .onChange(of: page?.prompt) { _, _ in answerError = nil }
        .modifier(RemoteChatPhotos(isPresented: $pickingPhotos, images: $draft.images,
                                   importing: $importing, error: $actionError))
        .alert("重命名聊天", isPresented: $renaming) {
            TextField("标题", text: $newTitle)
            Button("取消", role: .cancel) {}
            Button("保存") {
                let title = newTitle
                Task { await perform { try await store.renameRemoteChat(session, title: title) } }
            }.disabled(newTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .confirmationDialog("删除此聊天？此操作无法撤销。", isPresented: $deleting, titleVisibility: .visible) {
            Button("删除", role: .destructive) { remove(delete: true) }
            Button("取消", role: .cancel) {}
        }
    }

    private var subtitle: String {
        let host = store.host(session.hostID)?.name ?? session.hostID
        let tree = store.topology.sessionsByID[session.id]?.worktree
        let branch = tree?.branch.isEmpty == false ? tree?.branch : tree?.name
        return [host, branch].compactMap { $0 }.joined(separator: " · ")
    }

    private var header: some View {
        EloTopNavBar(background: palette.chatCanvas) {
            EloNavIconButton(icon: .back, accessibilityLabel: "返回", accessibilityIdentifier: "remoteChat.back") {
                dismiss()
            }
        } center: {
            EloNavTitle(title: session.displayTitle, subtitle: subtitle)
        } trailing: {
            Menu {
                Button("重命名", systemImage: "pencil") { newTitle = session.displayTitle; renaming = true }
                    .disabled(acting || !online)
                Button("停止", systemImage: "stop.circle", action: stop)
                    .disabled(acting || !online || (!running && page?.status != "waiting"))
                Button("归档", systemImage: "archivebox") { remove(delete: false) }.disabled(acting || !online)
                Button("复制对话 ID", systemImage: "doc.on.doc") { UIPasteboard.general.string = chatID }
                Divider()
                Button("删除", systemImage: "trash", role: .destructive) { deleting = true }.disabled(acting || !online)
            } label: {
                EloLineIcon(kind: .more, size: 19, lineWidth: 2).foregroundStyle(palette.ink)
                    .frame(width: 36, height: 36).contentShape(Rectangle())
            }.accessibilityLabel("聊天操作")
        }
    }

    private var feed: some View {
        DailyChatMessageList(
            configuration: .init(chatID: chatID, hasPage: page != nil, hasEarlier: timeline.hasEarlier,
                                 fetchError: online ? fetchingError : "主机离线，重新连接后将自动刷新。",
                                 provider: agent, modelTitle: page?.model ?? "", acting: acting, command: command),
            cache: presentation, scrollHUD: scroll, loading: loading,
            onEarlier: { Task { await earlier() } }, onRetry: { wakeup?.yield() }, onRead: {},
            onPickModel: { modelRefresh += 1 }, onSelectPrompt: { draft.text = $0 },
            onQuote: { text in
                let quote = text.components(separatedBy: "\n").map { "> " + $0 }.joined(separator: "\n")
                draft.text = quote + "\n\n" + draft.text
            }, onProceed: proceed
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .chatScrollFade()
        .overlay { jumpControls }
    }

    private var jumpControls: some View {
        let index = scroll.atBottom ? presentation.turns.count - 1 : scroll.readingRowID.flatMap { presentation.turnByRow[$0] } ?? 0
        return ZStack(alignment: .bottom) {
            ChatTurnRailView(turns: presentation.turns, currentTurnIndex: index) { turn in
                scroll.jump(follow: false)
                command = .item(turn.anchorRowKey, animated: !UIAccessibility.isReduceMotionEnabled)
            }
            if !scroll.atBottom || !scroll.following {
                ChatJumpToLatestPill {
                    scroll.jump(follow: true)
                    command = .bottom(animated: true)
                }
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
    }

    @ViewBuilder private func dock(_ page: RemoteChatSnapshotPayload) -> some View {
        let plan = page.plan ?? []
        let queue = page.queuedMessages ?? []
        if !plan.isEmpty || !queue.isEmpty || page.recovery != nil || page.prompt != nil {
            ChatCappedScroll(limit: max(120, min(560, height - 152)), showsCardShadows: true) {
                VStack(spacing: 6) {
                    if !plan.isEmpty { ChatPlanDockView(plan: plan, compact: page.prompt != nil) }
                    if !queue.isEmpty {
                        ChatQueueBarView(items: queue.map(ChatQueueBarView.Item.init), paused: page.queuePaused == true,
                                         pauseReason: page.queuePauseReason)
                    }
                    if let recovery = page.recovery {
                        DailyChatRecoveryCardV2(recovery: recovery, reason: page.reason, disabled: acting || !online,
                                                onRetry: { recover("now") }, onDismiss: { recover("cancel") })
                    }
                    if let prompt = page.prompt {
                        ChatInteractionDockView(
                            interaction: ChatInteractionNormalizer.normalize(dailyPrompt: prompt, agent: page.agent),
                            pendingCount: page.pendingPromptCount ?? 0, busy: acting || !online, error: answerError,
                            onSubmit: { submission in Task { await answer(submission, prompt: prompt) } },
                            onOpenFile: { if let url = ChatLink.fileURL($0) { openURL(url) } }
                        ).id(prompt.id)
                    }
                }.padding(.horizontal, 12).padding(.vertical, 6)
            }.defaultScrollAnchor(.bottom, for: .initialOffset)
        }
    }
}

private extension RemoteChatConversation {
    var models: [MinimalAgentOption] {
        RemoteChatCatalog.options(agent: agents.first { $0.id == agent }, fallbackAgent: agent,
                                  live: page?.liveOptions, current: page?.model)
    }

    var composer: some View {
        let catalog = models
        let active = catalog[0]
        let effort = active.validEffort(.init(apiValue: page?.effort ?? "auto"))
        let selection = Binding<String>(get: { active.id }, set: { id in
            guard let option = catalog.first(where: { $0.id == id }), id != active.id else { return }
            setOptions(model: option.cliModel, effort: option.validEffort(effort))
        })
        let level = Binding<MinimalEffortLevel>(get: { effort }, set: {
            if $0 != effort { setOptions(model: active.cliModel, effort: $0) }
        })
        let stopAction: (() -> Void)? = running ? { stop() } : nil
        let photos: (() -> Void)? = importing || draft.images.count >= RemoteChatPhotos.limit ? nil : { pickingPhotos = true }
        let capsule = MinimalCapsuleComposer(
                text: $draft.text, placeholder: "询问 ELO", context: .chat, models: catalog,
                selectedModelID: selection, effort: level, hasAttachments: !draft.images.isEmpty,
                canSend: canSend, isLoadingModels: loadingModels, onRefreshModels: { modelRefresh += 1 },
                isSending: acting || importing, isWorking: running,
                stopAccessibilityID: "remoteChat.stop", inputAccessibilityID: "remoteChat.input",
                sendAccessibilityID: "remoteChat.send", stopGuard: stopGuard, onStop: stopAction,
                voice: MinimalCapsuleVoiceConfig(
                    context: { VoiceContext(names: [session.displayTitle, active.displayName], recentText: draft.text, agentLine: nil) },
                    onFinished: { text, zone in
                        guard draft.appendVoice(text, to: scope) != nil, zone == .send,
                              VoiceSettings.shared.preferences.afterRelease == .send else { return }
                        send()
                    }
                ),
                callbacks: MinimalCapsuleComposerCallbacks(onPhotos: photos),
                onSend: send
            )
        let warning = actionError ?? page?.cannotSend ?? (page?.recovery == nil ? page?.reason : nil)
        return VStack(alignment: .leading, spacing: 6) {
            if let warning, !warning.isEmpty {
                Text(warning).font(.caption).foregroundStyle(palette.bad).textSelection(.enabled)
            }
            RemoteChatThumbnails(images: $draft.images)
            capsule.disabled(draft.scope != scope)
        }
        .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 6)
    }

    func project() {
        guard let page else { return }
        presentation.update(events: timeline.events, status: page.status == "starting" ? "working" : page.status,
                            activeTurn: page.activeTurn, lastTurn: page.lastTurn, cwd: session.directory,
                            modelFallback: page.model, language: lang,
                            allowsProceed: page.cannotSend == nil && page.queuedMessages?.isEmpty != false)
    }

    func poll() async {
        guard phase == .active, current, online else { return }
        let owner = source
        // Keep one fetch in flight and coalesce bursts into one follow-up.
        // Cancellation on every streamed update can otherwise starve a slow Relay.
        let (requests, sink) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        var timer: Task<Void, Never>?
        defer { timer?.cancel(); sink.finish() }
        wakeup = sink
        sink.yield()
        var force = true
        for await _ in requests {
            guard !Task.isCancelled, current, source == owner else { return }
            timer?.cancel()
            var input: [String: JSONValue] = ["chatId": .string(chatID), "limit": 120]
            if !force, let version = timeline.version { input["afterVersion"] = .number(Double(version)) }
            loading.fetching = true
            do {
                defer { loading.fetching = false }
                let response = try await store.command("remote-chat:snapshot", input: .object(input),
                                                       targetHostID: session.hostID, as: RemoteChatSnapshotResponse.self)
                guard !Task.isCancelled, current, source == owner else { return }
                guard response.chatId == chatID else { throw MacError.invalidResponse }
                try timeline.update(response)
                if response.unchanged != true { project() }
                fetchingError = nil
                force = false
            } catch {
                guard !Task.isCancelled, current else { return }
                fetchingError = error.localizedDescription
                force = true
            }
            let delay = fetchingError != nil ? Duration.seconds(4) : RemoteChatTimeline.pollDelay(for: page?.status)
            // The first snapshot after a deferred send may still show the preceding idle turn.
            let initial = waitingForDelivery
            waitingForDelivery = false
            if let interval = delay ?? (initial ? .milliseconds(1200) : nil) {
                timer = Task {
                    do { try await Task.sleep(for: interval) } catch { return }
                    sink.yield()
                }
            }
        }
    }

    func earlier() async {
        guard !loading.paging, let before = timeline.events.first?.id, current, online else { return }
        loading.paging = true
        defer { loading.paging = false }
        let owner = source
        do {
            let result = try await store.command("remote-chat:snapshot", input: [
                "chatId": .string(chatID), "beforeEventId": .string(before), "limit": 120
            ], targetHostID: session.hostID, as: RemoteChatSnapshotResponse.self)
            guard current, source == owner, result.chatId == chatID, let earlier = result.snapshot else { return }
            timeline.prepend(earlier, before: before)
            project()
            if result.version != timeline.version { wakeup?.yield() }
        } catch { fetchingError = error.localizedDescription }
    }

    func loadModels() async {
        if modelOwner != source.owner {
            modelOwner = source.owner
            agents = []
        }
        let force = lastModelRefresh != modelRefresh
        lastModelRefresh = modelRefresh
        guard online, store.supports(command: "remote-chat:models", forHostID: session.hostID) else {
            loadingModels = false
            return
        }
        loadingModels = agents.isEmpty
        defer { if !Task.isCancelled { loadingModels = false } }
        do {
            try await store.readRemoteChatModelSnapshots(targetHostID: session.hostID, refresh: force) { result in
                guard current, !result.agents.isEmpty else { return }
                if result.discoveryPending == true && !result.agents.contains(where: \.available) { return }
                agents = result.agents
                loadingModels = false
            }
        } catch {
            if !Task.isCancelled, force { actionError = error.localizedDescription }
        }
    }

    func perform(_ operation: () async throws -> Void) async {
        guard current, !acting, online else { return }
        acting = true
        actionError = nil
        defer { acting = false }
        do {
            try await operation()
            wakeup?.yield()
        } catch { actionError = error.localizedDescription }
    }

    func stop() {
        guard !stopGuard.stopGuarded else { return }
        Task {
            await perform {
                _ = try await store.command("remote-chat:stop", input: ["chatId": .string(chatID)], targetHostID: session.hostID)
            }
        }
    }

    func remove(delete: Bool) {
        Task {
            await perform {
                try await store.removeRemoteChat(session, delete: delete)
                dismiss()
            }
        }
    }

    func recover(_ action: String) {
        Task {
            await perform {
                _ = try await store.command("remote-chat:recover", input: [
                    "chatId": .string(chatID), "action": .string(action)
                ], targetHostID: session.hostID)
            }
        }
    }

    func setOptions(model: String, effort: MinimalEffortLevel) {
        Task {
            await perform {
                _ = try await store.command("remote-chat:options", input: [
                    "chatId": .string(chatID), "model": .string(model), "effort": .string(effort.rawValue)
                ], targetHostID: session.hostID)
            }
        }
    }

    func answer(_ submission: ChatInteractionSubmission, prompt: DailyChatPrompt) async {
        guard current, online, !acting, page?.prompt == prompt,
              let request = submission.dailyRequest(chatID: chatID, prompt: prompt, agent: agent) else { return }
        let owner = source
        acting = true
        answerError = nil
        defer { acting = false }
        if request.needsApproval {
            guard await BiometricSecurityManager.shared.authenticateForApproval(
                reason: lang.t("Authenticate to approve this remote action", zh: "验证身份以批准远程操作")
            ) else { return }
        }
        guard !Task.isCancelled, current, source == owner, page?.prompt == prompt else { return }
        do {
            try await store.command("remote-chat:answer", input: request.input, targetHostID: session.hostID)
            wakeup?.yield()
        } catch {
            if current && page?.prompt == prompt {
                answerError = submission.interaction.containsSecret ? "提交失败，请重试。" : error.localizedDescription
            }
        }
    }

    func send() {
        guard canSend else { return }
        let revision = draft.revision
        Task {
            guard canSend, revision == draft.revision else { return }
            await perform {
                try await deliver(text: draft.text.trimmingCharacters(in: .whitespacesAndNewlines),
                                  images: draft.images, revision: revision)
            }
        }
    }

    func proceed(_ artifact: ChatArtifactModel) async throws {
        guard current, online, !acting, presentation.canProceed,
              case .artifact(_, _, let live) = presentation.block(for: "artifact:" + artifact.id),
              live == artifact else { throw MacError.invalidResponse }
        acting = true
        defer { acting = false }
        try await deliver(text: ChatArtifactCardView.proceedMessage(artifact, zh: lang.isChinese), images: [], revision: nil)
        wakeup?.yield()
    }

    func deliver(text: String, images: [DailyChatImage], revision: Int?) async throws {
        var fields: [String: JSONValue] = [
            "chatId": .string(chatID), "text": .string(text), "images": .array(images.map(\.payload))
        ]
        if running { fields["mode"] = "queue" }
        let submission = DailyChatSubmission(scope: scope, revision: revision ?? -1, payload: fields, retry: retry)
        let drafts = DraftPersistenceHelper.shared
        if revision != nil { drafts.beginSubmission(submission) }
        retry = submission
        let bubble = DailyPendingMessage(submission, connection: connection, instance: store.remoteInstanceID)
        pending = bubble
        defer {
            pending = nil
            if revision != nil { drafts.endSubmission(submission) }
        }
        stopGuard.arm()
        let result = try await store.command("remote-chat:send", input: submission.request, targetHostID: session.hostID,
                                             requestID: submission.messageID)
        guard current, let returnedID = result["chat"]["id"].string,
              bubble.matches(scope: scope, connection: connection, instance: store.remoteInstanceID),
              bubble.accepts(chatID: returnedID, echo: result["clientMessageId"].string) else { throw MacError.invalidResponse }
        if let error = result["sendError"].string, !error.isEmpty { throw MacError.server(error) }
        retry = nil
        waitingForDelivery = result["deliveryPending"].bool
        if let revision, draft.scope == scope, draft.revision == revision, drafts.clearSubmittedDraft(submission) {
            draft.bind(scope, record: nil)
        }
        scroll.jump(follow: true)
        command = .bottom(animated: true)
    }
}

struct RemoteChatThumbnails: View {
    @Binding var images: [DailyChatImage]

    var body: some View {
        if !images.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(images.indices, id: \.self) { index in
                        DailyChatComposerThumbnail(image: images[index]) {
                            if images.indices.contains(index) { images.remove(at: index) }
                        }
                    }
                }
            }
        }
    }
}

struct RemoteChatPhotos: ViewModifier {
    static let limit = 8
    @Binding var isPresented: Bool
    @Binding var images: [DailyChatImage]
    @Binding var importing: Bool
    @Binding var error: String?
    @State private var picked: [PhotosPickerItem] = []

    func body(content: Content) -> some View {
        content
            .photosPicker(isPresented: $isPresented, selection: $picked,
                          maxSelectionCount: max(1, Self.limit - images.count), matching: .images)
            .task(id: picked) {
                guard !picked.isEmpty else { return }
                importing = true
                defer { importing = false; picked = [] }
                for item in picked.prefix(max(0, Self.limit - images.count)) {
                    do {
                        guard let data = try await item.loadTransferable(type: Data.self),
                              let image = await Task.detached(priority: .userInitiated, operation: {
                                  Self.compressed(data)
                              }).value else { throw MacError.invalidResponse }
                        guard !Task.isCancelled else { return }
                        images.append(image)
                    } catch {
                        if !Task.isCancelled { self.error = "无法读取或压缩图片，请重新选择。" }
                    }
                }
            }
    }

    /// Eight JPEGs including base64 expansion must fit in one ~3 MiB command.
    /// ImageIO downsamples the original before decoding its pixels.
    nonisolated static func compressed(_ input: Data) -> DailyChatImage? {
        guard let source = CGImageSourceCreateWithData(input as CFData, nil) else { return nil }
        for size in [1920, 1440, 1080, 800, 480] {
            let settings: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: size
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, settings as CFDictionary) else { continue }
            for quality in [0.84, 0.68, 0.54] {
                let bytes = NSMutableData()
                guard let destination = CGImageDestinationCreateWithData(bytes, "public.jpeg" as CFString, 1, nil) else { return nil }
                CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
                if CGImageDestinationFinalize(destination), bytes.length <= 230_000 {
                    return DailyChatImage(name: "image-\(UUID().uuidString).jpg", mimeType: "image/jpeg",
                                          data: (bytes as Data).base64EncodedString())
                }
            }
        }
        return nil
    }
}
