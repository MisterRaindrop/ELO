import SwiftUI
import PhotosUI
import ImageIO
import MoshiCore

/// Keep the submitted bubble independent of subsequent composer edits and other mutations.
struct DailyPendingMessage {
    let scope: ConversationScope
    let connection: UUID
    let instance: String?
    let id: String
    let chatID: String?
    let text: String
    let imageCount: Int
    let thumbnail: DailyChatImage?

    init(_ submission: DailyChatSubmission, connection: UUID, instance: String?) {
        scope = submission.scope
        self.connection = connection
        self.instance = instance
        id = submission.messageID
        chatID = submission.payload["chatId"]?.string
        text = String((submission.payload["text"]?.string ?? "").prefix(120))
        let images = submission.payload["images"]?.array ?? []
        imageCount = images.count
        thumbnail = images.first.flatMap { item in
            guard let data = item["data"].string else { return nil }
            return DailyChatImage(name: item["name"].string ?? "图片",
                                  mimeType: item["mimeType"].string ?? "image/jpeg", data: data)
        }
    }

    func matches(scope: ConversationScope, connection: UUID, instance: String?) -> Bool {
        // A legacy or first command may be the first response carrying an instance ID.
        self.scope == scope && self.connection == connection && (self.instance == nil || self.instance == instance)
    }

    /// Older Mac versions omit the echo. A supplied echo must identify this exact request.
    func accepts(chatID: String, echo: String?) -> Bool {
        !chatID.isEmpty && (self.chatID == nil || self.chatID == chatID) && (echo == nil || echo == id)
    }

    static func failureMessage(_ error: Error, dispatched: Bool) -> String {
        let status = (error as? MacError)?.statusCode ?? 0
        if !dispatched || [400, 401, 403, 404, 405, 413, 415, 422, 429].contains(status) {
            return "发送失败。\(error.localizedDescription)"
        }
        // A timeout, disconnect or missing/malformed acknowledgement can follow a successful write.
        return "发送结果未知。请先核对对话记录再重试。\(error.localizedDescription)"
    }
}

struct DailyPendingBubble: View {
    let message: DailyPendingMessage
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        HStack {
            Spacer(minLength: 32)
            VStack(alignment: .trailing, spacing: 4) {
                HStack(spacing: 8) {
                    if let thumbnail = message.thumbnail {
                        DailyChatImagePreviewThumbnail(image: thumbnail, side: 44, cornerRadius: 8)
                    }
                    if message.imageCount > 1 || (message.imageCount > 0 && message.thumbnail == nil) {
                        Text("\(message.imageCount) 张图片").font(.caption)
                    }
                    if !message.text.isEmpty {
                        Text(verbatim: message.text).font(.callout).lineLimit(2)
                    }
                }
                .padding(10)
                .chatGlassBubble()
                HStack(spacing: 5) {
                    ProgressView().controlSize(.mini)
                    Text("发送中").font(.caption)
                }
                .foregroundStyle(palette.secondary)
            }
        }
        .padding(.horizontal, 12)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("dailyChat.pendingMessage")
    }
}

/// One active fetch or page load. A burst leaves only the newest request,
/// including when the active caller is a cancelled scene task.
@MainActor final class ChatRefreshQueue {
    private var busy = false
    private var pending: (@MainActor () async -> Void)?

    func run(_ operation: @escaping @MainActor () async -> Void) async {
        if busy { pending = operation; return }
        busy = true
        await operation()
        while let next = pending {
            pending = nil
            if Task.isCancelled {
                // A replacement foreground task may have queued the new fetch.
                await Task { await next() }.value
            } else {
                await next()
            }
        }
        busy = false
    }
}

@Observable @MainActor final class DailyChatStore {
    private(set) var chatsRevision: UInt64 = 0
    private(set) var chats: [DailyChatSummary] = [] { didSet { chatsRevision &+= 1 } }
    private var connection: UUID?
    func matches(_ store: WorkspaceStore) -> Bool {
        connection == store.connectionGeneration && instanceID == store.remoteInstanceID
    }
    private(set) var error: String?
    private(set) var loaded = false
    private var version = -1
    private var clientID: ObjectIdentifier?
    private var instanceID: String?
    @ObservationIgnored private var listQueue = ChatRefreshQueue()
    private var refreshID: UUID?
    private var lastRefresh: Date?

    var unreadCount: Int { chats.count { $0.unread || $0.hasPendingPrompt } }
    func summary(_ id: String?) -> DailyChatSummary? { chats.first { $0.id == id } }

    static func supported(_ store: WorkspaceStore) -> Bool {
        store.macClient != nil && store.capabilities.contains("daily-chat:list")
    }

    func reset(for store: WorkspaceStore) {
        let client = store.macClient.map(ObjectIdentifier.init)
        guard client != clientID || !matches(store) else { return }
        connection = store.connectionGeneration
        clientID = client
        instanceID = store.remoteInstanceID
        chats = []
        error = nil
        loaded = false
        version = -1
        refreshID = nil
        listQueue = ChatRefreshQueue()
        lastRefresh = nil
    }

    private struct ListPayload: Decodable, Sendable {
        let chats: [DailyChatSummary]
        let summaryVersion: Int?
    }

    struct MutationPayload: Decodable, Sendable {
        let summaryVersion: Int?
        let chat: DailyChatSummary?
        var clientMessageId: String? = nil
    }

    func refresh(_ store: WorkspaceStore, force: Bool = false) async {
        reset(for: store)
        guard Self.supported(store) else { return }
        if !force, refreshID != nil { return }
        let generation = store.connectionGeneration
        await listQueue.run { [weak self] in
            guard let self, generation == store.connectionGeneration else { return }
            await self.fetchList(store, force: force)
        }
    }

    private func fetchList(_ store: WorkspaceStore, force: Bool) async {
        if !force, let lastRefresh, Date().timeIntervalSince(lastRefresh) < 3 { return }
        let refresh = UUID()
        refreshID = refresh
        defer { if refreshID == refresh { refreshID = nil } }
        do {
            let value = try await store.command("daily-chat:list", input: .null, as: ListPayload.self)
            guard !Task.isCancelled, refreshID == refresh, matches(store) else { return }
            let revision = value.summaryVersion ?? 0
            if revision >= version {
                let ordered = value.chats.sorted(by: DailyChatSummary.displayOrder)
                if ordered != chats { chats = ordered }
                version = revision
            }
            loaded = true
            error = nil
            lastRefresh = .now
        } catch {
            if !Task.isCancelled, refreshID == refresh, matches(store) { self.error = error.localizedDescription }
        }
    }

    func apply(_ payload: MutationPayload, store: WorkspaceStore, removedID: String? = nil) {
        reset(for: store)
        guard let revision = payload.summaryVersion, revision >= version else { return }
        if let removedID {
            chats.removeAll { $0.id == removedID }
        } else if let chat = payload.chat {
            var ordered = chats.filter { $0.id != chat.id }
            let index = ordered.firstIndex { DailyChatSummary.displayOrder(chat, $0) } ?? ordered.endIndex
            ordered.insert(chat, at: index)
            if chats != ordered { chats = ordered }
        } else {
            return
        }
        version = revision
    }

    func apply(_ chat: DailyChatSummary, summaryVersion: Int, store: WorkspaceStore) {
        apply(MutationPayload(summaryVersion: summaryVersion, chat: chat), store: store)
    }
}

struct DailyChatListView: View {
    let chats: DailyChatStore
    let coordinator: NavigationCoordinator
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var search = ""
    @State private var options = DailyChatActions()

    private var visibleChats: [DailyChatSummary] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return query.isEmpty ? chats.chats : chats.chats.filter {
            $0.title.localizedCaseInsensitiveContains(query)
                || $0.modelLabel.localizedCaseInsensitiveContains(query)
                || $0.shortModelLabel.localizedCaseInsensitiveContains(query)
        }
    }

    var body: some View {
        Group {
            if !DailyChatStore.supported(store) {
                DailyChatUnavailableView(isConnected: store.macClient != nil)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                let visible = visibleChats
                List {
                    if let error = chats.error {
                        ErrorText(text: error).listRowBackground(palette.background)
                    }
                    if visible.isEmpty, chats.loaded {
                        Group {
                            if search.isEmpty {
                                ContentUnavailableView("暂无对话", systemImage: "bubble.left",
                                                       description: Text("点右上角开始日常 Chat。"))
                            } else { ContentUnavailableView.search(text: search) }
                        }
                        .listRowBackground(palette.background)
                    } else if !chats.loaded && chats.error == nil {
                        ProgressView().listRowBackground(palette.background)
                    }
                    let split = visible.firstIndex { !$0.pinned } ?? visible.endIndex
                    chatSection("置顶", chats: visible[..<split])
                    chatSection("最近对话", chats: visible[split...])
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索标题或模型")
                .refreshable { await chats.refresh(store, force: true) }
            }
        }
        .background(palette.background)
        .navigationTitle("Chat")
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            Button("新建对话", systemImage: "square.and.pencil") { coordinator.push(.dailyChat(chatID: nil)) }
                .disabled(!DailyChatStore.supported(store))
        }
        .modifier(DailyChatActionAlerts(options: options, chats: chats))
    }

    @ViewBuilder private func chatSection(_ title: String, chats summaries: ArraySlice<DailyChatSummary>) -> some View {
        if !summaries.isEmpty {
            Section {
                ForEach(summaries) { chat in
                    NavigationLink(value: PrimaryRoute.dailyChat(chatID: chat.id)) { DailyChatListRowV2(chat: chat).equatable() }
                        .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
                        .listRowBackground(palette.background)
                        .alignmentGuide(.listRowSeparatorLeading) { _ in 52 }
                        .contextMenu { actions(for: chat) }
                        .swipeActions(edge: .leading) {
                            Button(chat.pinned ? "取消置顶" : "置顶", systemImage: chat.pinned ? "pin.slash" : "pin") {
                                options.pin(chat, store: store, chats: chats)
                            }.tint(.indigo)
                        }
                        .swipeActions(allowsFullSwipe: false) {
                            Button("删除", systemImage: "trash", role: .destructive) { options.deleting = chat }
                            Button("重命名", systemImage: "pencil") { options.startRename(chat) }.tint(.gray)
                        }
                }
            } header: { ListHeader(title: title) }
        }
    }

    @ViewBuilder private func actions(for chat: DailyChatSummary) -> some View {
        Button(chat.pinned ? "取消置顶" : "置顶", systemImage: chat.pinned ? "pin.slash" : "pin") {
            options.pin(chat, store: store, chats: chats)
        }
        Button("重命名", systemImage: "pencil") { options.startRename(chat) }
        Button("删除", systemImage: "trash", role: .destructive) { options.deleting = chat }
    }
}

@Observable @MainActor private final class DailyChatActions {
    var renaming: DailyChatSummary?
    var title = ""
    var deleting: DailyChatSummary?
    var error: String?
    private var pending = false

    func startRename(_ chat: DailyChatSummary) { title = chat.title; renaming = chat }

    func pin(_ chat: DailyChatSummary, store: WorkspaceStore, chats: DailyChatStore) {
        run("pin", ["chatId": .string(chat.id), "pinned": .bool(!chat.pinned)], store: store, chats: chats)
    }

    func rename(_ chat: DailyChatSummary, store: WorkspaceStore, chats: DailyChatStore) {
        run("rename", ["chatId": .string(chat.id), "title": .string(title)], store: store, chats: chats)
    }

    func delete(_ chat: DailyChatSummary, store: WorkspaceStore, chats: DailyChatStore, complete: (() -> Void)?) {
        run("delete", ["chatId": .string(chat.id)], store: store, chats: chats, removedID: chat.id, complete: complete)
    }

    private func run(_ action: String, _ input: JSONValue, store: WorkspaceStore, chats: DailyChatStore,
                     removedID: String? = nil, complete: (() -> Void)? = nil) {
        guard !pending else { return }
        pending = true
        Task {
            defer { pending = false }
            do {
                let payload = try await store.command("daily-chat:" + action, input: input, as: DailyChatStore.MutationPayload.self)
                chats.apply(payload, store: store, removedID: removedID)
                complete?()
                await chats.refresh(store, force: true)
            } catch { self.error = error.localizedDescription }
        }
    }
}

private struct DailyChatActionAlerts: ViewModifier {
    @Bindable var options: DailyChatActions
    let chats: DailyChatStore
    var onDelete: (() -> Void)? = nil
    @Environment(WorkspaceStore.self) private var store

    func body(content: Content) -> some View {
        content
            .alert("重命名对话", isPresented: presented($options.renaming), presenting: options.renaming) { chat in
                TextField("标题", text: $options.title)
                Button("保存") { options.rename(chat, store: store, chats: chats) }
                Button("取消", role: .cancel) {}
            }
            .alert("删除对话？", isPresented: presented($options.deleting), presenting: options.deleting) { chat in
                Button("删除", role: .destructive) { options.delete(chat, store: store, chats: chats, complete: onDelete) }
                Button("取消", role: .cancel) {}
            } message: { Text($0.title) }
            .alert("操作未完成", isPresented: presented($options.error)) {
                Button("确定", role: .cancel) {}
            } message: { Text(options.error ?? "") }
    }

    private func presented<T>(_ value: Binding<T?>) -> Binding<Bool> {
        Binding(get: { value.wrappedValue != nil }, set: { if !$0 { value.wrappedValue = nil } })
    }
}

struct DailyChatConversationView: View {
    let chatID: String?
    let chats: DailyChatStore
    let coordinator: NavigationCoordinator
    var showDrawerButton: Bool = false
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.scenePhase) private var phase
    @Environment(\.dismiss) private var dismiss
    @Environment(\.eloLanguage) private var lang
    @State private var stopGuard = ComposerStopGuard()
    @State private var answerError: String?
    @State private var artifactRetry: (artifact: ChatArtifactModel, submission: DailyChatSubmission)?
    @State private var chatHeight: CGFloat = 740
    @State private var createdID: String?
    @State private var timeline = DailyChatTimeline()
    @State private var retryMessage: DailyChatSubmission?
    @State private var pendingMessage: DailyPendingMessage?
    private var draftScope: ConversationScope { store.dailyScope(id) }
    private var draftKey: DraftKey { .scoped(.daily, draftScope) }
    @State private var draft = DailyComposerDraft()
    @State private var picked: [PhotosPickerItem] = []
    @State private var importing = false
    @State private var models: [DailyChatModelOption] = []
    @State private var selectedModelID: String?
    @State private var effort = "auto"
    @State private var permissionOverride: String?
    @State private var loadingModels = false
    @State private var modelRefresh = 0
    @State private var lastModelRefresh = 0
    @State private var modelConnection: UUID?
    @State private var showModels = false
    @State private var showPromote = false
    @State private var promotingNotice: String?
    @State private var options = DailyChatActions()
    @State private var error: String?
    @State private var fetchError: String?
    @State private var acting = false
    @State private var loading = DailyChatPageLoading()
    @State private var refreshQueue = ChatRefreshQueue()
    @State private var presentationCache = DailyChatPresentationCache()
    @State private var scrollHUD = DailyChatScrollHUDState()
    @State private var scrollCommand: ChatFeedScrollCommand?
    @State private var visibleReplySeq: Int?
    @State private var consumedReplySeq = -1
    @State private var reading = false
    @State private var talkBar = VoiceSettings.shared.preferences.talkBar
    @State private var continuousVoice = ContinuousVoiceController()
    @State private var showPhotoPicker = false

    private var id: String? { createdID ?? chatID }
    private var summary: DailyChatSummary? { chats.summary(id) }
    private var page: DailyChatPage? { timeline.page }
    private var title: String { summary?.title ?? (id == nil ? "新对话" : "日常 Chat") }
    private var status: String { page?.snapshot.status ?? summary?.status ?? "idle" }
    private var effectiveStatus: String {
        page?.snapshot.prompt != nil || status == "waiting_permission" ? "waiting" : status
    }
    private var running: Bool { effectiveStatus == "working" || effectiveStatus == "waiting" }
    private var modelFallback: String? { page?.snapshot.model ?? summary?.binding["model"].string }
    private var selectedModel: DailyChatModelOption? {
        if let selectedModelID {
            return DailyChatModelOption.resolve(savedID: selectedModelID, in: models)
        }
        if let binding = summary?.binding { return models.first { $0.matches(binding) } }
        return models.first { $0.isDefault == true && $0.isSelectable } ?? models.first(where: \.isSelectable)
    }
    private var supportsImages: Bool { selectedModel?.capabilities.supportsImages == true }
    private var provider: String {
        if let model = selectedModel { return (model.binding["provider"].string ?? model.driver).lowercased() }
        return summary?.providerKey ?? page?.snapshot.agent.lowercased() ?? ""
    }
    private var modelTitle: String {
        if let model = selectedModel {
            return model.binding["model"].string.map(AgentTranscript.shortModelName) ?? model.label
        }
        return summary?.shortModelLabel ?? page?.snapshot.model.map(AgentTranscript.shortModelName) ?? "选择模型"
    }
    private var effortLabel: String? { effort == "auto" ? nil : Self.effortName(effort) }
    private var supportsPermissions: Bool { ["codex", "claude"].contains(selectedModel?.driver ?? summary?.driver ?? "") }
    private var permission: String { permissionOverride ?? summary?.permission ?? "read-only" }
    private var permissionLabel: String? {
        guard supportsPermissions else { return nil }
        return permission == "approve-each" ? "逐项批准" : "只读"
    }
    private var modelSubtitle: String { [modelTitle, effortLabel, permissionLabel].compactMap { $0 }.joined(separator: " · ") }

    private var conversationWithToolbar: some View {
        conversation
            .task(id: draftScope) {
                let target = draftScope
                if draft.scope != target {
                    let saved = await DraftPersistenceHelper.shared.loadRecord(for: draftKey)
                    guard !Task.isCancelled, draftScope == target else { return }
                    draft.bind(target, record: saved)
                }
                consumeComposerIntent()
            }
            .onChange(of: coordinator.composerRequestID) { _, _ in consumeComposerIntent() }
            .background(palette.chatCanvas)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.hidden, for: .tabBar)
            .onAppear {
                talkBar = VoiceSettings.shared.preferences.talkBar
                syncPresentationAndPrewarm()
            }
            .onChange(of: acting) { _, busy in presentationCache.busy = busy }
            .onChange(of: effectiveStatus) { _, _ in syncPresentationAndPrewarm() }
            .onChange(of: modelFallback) { _, _ in syncPresentationAndPrewarm() }
            .onChange(of: lang) { _, _ in syncPresentationAndPrewarm() }
            .onChange(of: page?.snapshot.prompt) { _, _ in answerError = nil }
            .onChange(of: palette.dark) { _, _ in
                prewarm()
            }
            .toolbar {
                if showDrawerButton {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            coordinator.openDrawer()
                        } label: {
                            EloLineIcon(kind: .menu, size: 19, lineWidth: 1.9)
                                .foregroundStyle(palette.ink)
                        }
                        .accessibilityLabel("打开侧边栏")
                    }
                }
                ToolbarItem(placement: .principal) {
                    // HANDOVER-SPEC §2.8 & §5: Strictly passive Chat header (no dropdown, not tappable).
                    MinimalPassiveChatNavHeader(
                        title: title,
                        modelSubtitle: modelSubtitle,
                        compactTitle: true,
                        maxWidth: SessionTitleView.maxTitleWidth(
                            containerWidth: HoldToTalkButton.screenSize.width,
                            trailingButtonCount: id != nil ? 2 : 1
                        )
                    )
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if id != nil {
                        Button {
                            if UIDevice.current.userInterfaceIdiom == .pad {
                                coordinator.push(.dailyChat(chatID: nil))
                            } else {
                                coordinator.openDailyChat(nil)
                            }
                        } label: {
                            EloLineIcon(kind: .edit, size: 17, lineWidth: 1.85)
                                .foregroundStyle(palette.ink)
                        }
                        .accessibilityLabel("新建对话")
                        .disabled(!DailyChatStore.supported(store))
                    }
                    menu
                }
            }
    }

    private var conversationWithSheets: some View {
        conversationWithToolbar
            .photosPicker(
                isPresented: $showPhotoPicker,
                selection: $picked,
                maxSelectionCount: max(1, 8 - draft.images.count),
                matching: .images
            )
            .chatLinkPreviews(workingDirectory: page?.workingDirectory)
            .modifier(DailyChatActionAlerts(options: options, chats: chats, onDelete: { dismiss() }))
            .sheet(isPresented: $showModels) { modelPicker }
            .sheet(isPresented: $showPromote) {
                if let id {
                    DailyChatPromoteSheet(chatID: id, preferredAgent: summary?.driver, chats: chats) { target, warning in
                        if let warning { promotingNotice = warning }
                        else if target.kind == "terminal-session", store.session(target.targetId) != nil {
                            coordinator.openTerminal(target.targetId)
                        } else { promotingNotice = "已转入\(target.kind == "workspace-chat" ? "工作区聊天" : "终端")「\(target.label ?? target.cwd)」。" }
                    }
                }
            }
            .alert("转入结果", isPresented: Binding(get: { promotingNotice != nil }, set: { if !$0 { promotingNotice = nil } })) {
                Button("确定", role: .cancel) {}
            } message: { Text(promotingNotice ?? "") }
    }

    var body: some View {
        conversationWithSheets
            .task(id: ModelRequest(connection: store.connectionGeneration, client: store.macClient.map(ObjectIdentifier.init),
                                   supported: DailyChatStore.supported(store), refresh: modelRefresh)) {
                await loadModels()
            }
            .task(id: PollKey(chatID: id, phase: phase, client: store.macClient.map(ObjectIdentifier.init), instance: store.remoteInstanceID)) {
                guard phase == .active else { return }
                while !Task.isCancelled, id != nil, DailyChatStore.supported(store) {
                    await refresh()
                    let intervalMs = store.isEventStreamConnected
                        ? (running ? 3_000 : 20_000)
                        : (running ? 900 : 4_000)
                    try? await Task.sleep(for: .milliseconds(intervalMs))
                }
            }
            .onChange(of: [store.unscopedDailyChatEventVersion, id.flatMap { store.dailyChatEventVersions[$0] } ?? 0]) { _, _ in
                guard phase == .active, id != nil, DailyChatStore.supported(store) else { return }
                Task { await refresh() }
            }
            .onChange(of: store.remoteInstanceID) { _, _ in resetConversation() }
            .onChange(of: chatID) { _, _ in
                createdID = nil
                resetConversation()
            }
            .onChange(of: summary?.binding, initial: true) { _, binding in
                if selectedModelID == nil {
                    effort = selectedModel?.variantEffort(for: binding?["model"].string) ?? binding?["effort"].string ?? "auto"
                }
            }
            .onChange(of: picked) { _, items in
                guard !items.isEmpty else { return }
                importing = true
                Task { await importImages(items) }
            }
            .onChange(of: phase) { _, next in
                if next == .background { stopVoice() }
            }
            .onDisappear { stopVoice() }
            .onChange(of: page?.lastReplySeq) { previous, current in
                guard phase == .active, VoiceSummarySpeaker.shared.autoSpeakEnabled,
                      let current, let previous = previous ?? (createdID == nil ? nil : 0), current > previous,
                      let latest = timeline.events.last(where: { $0.kind == "assistant" && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else { return }
                VoiceSummarySpeaker.shared.speakSummary(of: latest.text)
            }
    }

    private struct PollKey: Equatable {
        let chatID: String?
        let phase: ScenePhase
        let client: ObjectIdentifier?
        let instance: String?
    }

    private var conversation: some View {
        VStack(spacing: 0) {
            messageList
                .id(ObjectIdentifier(presentationCache))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .chatScrollFade()
                .overlay {
                    DailyChatJumpOverlay(cache: presentationCache, scrollHUD: scrollHUD) { command in
                        scrollCommand = command
                    }
                }
            if let pendingMessage, pendingMessage.matches(scope: draftScope, connection: store.connectionGeneration,
                                                         instance: store.remoteInstanceID) {
                DailyPendingBubble(message: pendingMessage).id(pendingMessage.id)
            }
            if let page, let id {
                DailyChatDock(page: page, acting: acting, error: answerError, height: chatHeight,
                              onRecover: { turn, action in Task { await recover(id, turn, action: action) } },
                              onSubmit: { submission in Task { await answer(submission, chatID: id) } })
            }
            if continuousVoice.isActive || continuousVoice.state != .idle {
                ContinuousVoiceBar(controller: continuousVoice) { continuousVoice.stop() }
                    .padding(.horizontal, 12).padding(.bottom, 6)
            }
            composer.background(palette.chatCanvas)
        }
        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { chatHeight = $0 }
    }

    private var messageList: some View {
        DailyChatMessageList(
            configuration: .init(
                chatID: id, hasPage: page != nil, hasEarlier: timeline.earlierCursor != nil,
                fetchError: fetchError, provider: id == nil ? provider : "", modelTitle: id == nil ? modelTitle : "",
                acting: acting, command: scrollCommand
            ),
            cache: presentationCache, scrollHUD: scrollHUD, loading: loading,
            onEarlier: { Task { await earlier() } }, onRetry: { Task { await refresh() } },
            onRead: { Task { await markVisibleRead() } },
            onPickModel: openModelPicker, onSelectPrompt: { draft.text = $0 },
            onQuote: { text in
                guard draft.scope == draftScope else { return }
                let quoted = text.components(separatedBy: "\n").map { "> " + $0 }.joined(separator: "\n")
                draft.text = quoted + "\n\n" + draft.text
            },
            onProceed: proceed
        )
    }

    @ViewBuilder private var menu: some View {
        Menu("对话操作", systemImage: "ellipsis.circle") {
            Button(
                continuousVoice.isActive ? "结束免提连续语音" : "免提连续语音（蓝牙耳机）",
                systemImage: continuousVoice.isActive ? "waveform.circle.fill" : "airpodspro"
            ) {
                toggleContinuousVoice()
            }
            if let chat = summary {
                Divider()
                Button("重命名", systemImage: "pencil") { options.startRename(chat) }
                Button(chat.pinned ? "取消置顶" : "置顶", systemImage: chat.pinned ? "pin.slash" : "pin") {
                    options.pin(chat, store: store, chats: chats)
                }
                Button("转入工作区聊天或终端", systemImage: "arrow.up.right") { showPromote = true }
                    .disabled(running || acting)
                if let targets = chat.promotedTargets, !targets.isEmpty {
                    Menu("已转入的会话") {
                        ForEach(targets) { target in
                            Button(target.label ?? target.cwd) {
                                if target.kind == "terminal-session", store.session(target.targetId) != nil {
                                    coordinator.openTerminal(target.targetId)
                                } else { promotingNotice = target.cwd }
                            }
                        }
                    }
                }
                Button("删除", systemImage: "trash", role: .destructive) { options.deleting = chat }
            }
        }
    }

    private func toggleContinuousVoice() {
        if continuousVoice.isActive {
            continuousVoice.stop()
        } else {
            continuousVoice.start(contextualStrings: voiceContext.names) { spoken in
                guard let revision = draft.appendVoice(spoken, to: draftScope) else { return }
                Task { await send(expectedRevision: revision) }
            }
        }
    }

    private func stopVoice() {
        continuousVoice.stop()
        VoiceSummarySpeaker.shared.stop()
    }

    private var voiceContext: VoiceContext {
        let names = [title, modelTitle].filter { !$0.isEmpty }
        let recent = timeline.events.suffix(6).compactMap(\.text).joined(separator: "\n")
        return VoiceContext(names: names, recentText: recent, agentLine: nil)
    }

    private var voiceReleaseTitle: String {
        VoiceSettings.shared.preferences.afterRelease.title(terminal: false)
    }

    private func consumeComposerIntent() {
        guard draft.scope == draftScope, let intent = coordinator.takeComposerIntent(for: draftScope, store: store) else { return }
        switch intent {
        case .beginVoice: talkBar = true
        case .text: draft.text = intent.appending(to: draft.text)
        }
    }

    private func voiceFinished(_ text: String, _ zone: VoiceZone) {
        guard let revision = draft.appendVoice(text, to: draftScope), zone == .send,
              VoiceSettings.shared.preferences.afterRelease == .send, canSend else { return }
        Task { await send(expectedRevision: revision) }
    }

    private var composer: some View {
        let catalog = MinimalComposerModelCatalog.options(from: models)
        let activeOptionID = selectedModel?.id
            ?? catalog.first(where: { $0.dailyChatModelID == selectedModelID || $0.id == selectedModelID })?.id
            ?? catalog.first?.id
            ?? MinimalAgentOption.defaults[0].id
        let modelSelectionBinding = Binding<String>(
            get: { activeOptionID },
            set: { nextID in
                if let option = catalog.first(where: { $0.id == nextID }), let liveID = option.dailyChatModelID {
                    selectedModelID = liveID
                    if let live = models.first(where: { $0.id == liveID }) {
                        effort = live.binding["effort"].string ?? "auto"
                    }
                } else {
                    selectedModelID = nextID
                }
            }
        )
        let effortSelectionBinding = Binding<MinimalEffortLevel>(
            get: {
                guard let active = catalog.first(where: { $0.id == activeOptionID }) else { return .auto }
                return active.validEffort(MinimalEffortLevel(apiValue: effort))
            },
            set: { effort = $0.rawValue }
        )

        return ChatDraftEditor(draft: draft) { text in
            composerContent(
                text: text,
                catalog: catalog,
                modelSelection: modelSelectionBinding,
                effortSelection: effortSelectionBinding
            )
            .disabled(draft.scope != draftScope)
        }
    }

    @ViewBuilder
    private func composerContent(
        text: Binding<String>,
        catalog: [MinimalAgentOption],
        modelSelection: Binding<String>,
        effortSelection: Binding<MinimalEffortLevel>
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            LegacyDraftRecovery(keys: [.dailyChat(chatID: id ?? "new")], destination: draftKey, text: text, images: draft.images)
            if let error, !error.isEmpty {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(palette.bad)
                    .padding(.horizontal, 16)
            }
            if let reason = page?.snapshot.cannotSend, !reason.isEmpty, reason != error {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                    .padding(.horizontal, 16)
            }
            if !draft.images.isEmpty {
                ScrollView(.horizontal) {
                    HStack(spacing: 8) {
                        ForEach(draft.images.indices, id: \.self) { index in
                            DailyChatComposerThumbnail(image: draft.images[index]) {
                                if draft.images.indices.contains(index) { draft.images.remove(at: index) }
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                }
                .scrollIndicators(.hidden)
            }
            if talkBar {
                composerTalkBar(text: text)
            } else {
                composerCapsuleBar(
                    text: text,
                    catalog: catalog,
                    modelSelection: modelSelection,
                    effortSelection: effortSelection
                )
            }
        }
        .onChange(of: VoiceSettings.shared.preferences.talkBar) { _, newValue in
            if talkBar != newValue { talkBar = newValue }
        }
    }

    private func composerTalkBar(text: Binding<String>) -> some View {
        VStack(spacing: 6) {
            if !text.wrappedValue.isEmpty {
                VoiceDraftPreview(
                    text: text.wrappedValue,
                    font: .subheadline,
                    foreground: palette.ink,
                    secondary: palette.secondary,
                    background: palette.fill,
                    edit: {
                        talkBar = false
                        VoiceSettings.shared.preferences.talkBar = false
                    }
                )
            }
            HStack(spacing: 8) {
                Button {
                    talkBar = false
                    VoiceSettings.shared.preferences.talkBar = false
                } label: {
                    Image(systemName: "keyboard")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .frame(width: 38, height: 38)
                        .background(palette.fill, in: Circle())
                        .controlHitTarget()
                }
                .buttonStyle(.plain)
                .accessibilityLabel("切换到键盘")
                HoldToTalkButton(
                    background: palette.fill,
                    foreground: palette.ink,
                    height: 40,
                    title: text.wrappedValue.isEmpty ? "按住 说话" : "按住 接着说",
                    canEdit: true,
                    releaseTitle: voiceReleaseTitle,
                    context: { voiceContext },
                    finished: voiceFinished
                )
                if running {
                    ComposerStopButton(guardState: stopGuard, accessibilityID: "dailyChat.interrupt", onStop: stop)
                        .disabled(acting)
                }
                if canSend && (!text.wrappedValue.isEmpty || !draft.images.isEmpty) {
                    Button {
                        Haptics.tap()
                        Task { await send() }
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(palette.invertedFg)
                            .frame(width: 38, height: 38)
                            .background(palette.invertedBg, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("发送")
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 6)
    }

    private func composerCapsuleBar(
        text: Binding<String>,
        catalog: [MinimalAgentOption],
        modelSelection: Binding<String>,
        effortSelection: Binding<MinimalEffortLevel>
    ) -> some View {
        let stopAction: (() -> Void)? = running ? { stop() } : nil
        let photoAction: (() -> Void)? = supportsImages && draft.images.count < 8 && !importing ? { showPhotoPicker = true } : nil
        let callbacks = MinimalCapsuleComposerCallbacks(
            onPhotos: photoAction,
            onVoice: {
                talkBar = true
                VoiceSettings.shared.preferences.talkBar = true
            },
            onReferenceKnowledge: {
                coordinator.openFullSettings(initialRoute: .knowledgeBase)
            }
        )
        return MinimalCapsuleComposer(
            text: text,
            placeholder: "询问 ELO",
            context: .chat,
            models: catalog,
            selectedModelID: modelSelection,
            effort: effortSelection,
            permissionLabel: permissionLabel,
            hasAttachments: !draft.images.isEmpty,
            canSend: canSend,
            isLoadingModels: loadingModels,
            onRefreshModels: { modelRefresh += 1 },
            isSending: acting, isWorking: running,
            stopAccessibilityID: "dailyChat.interrupt", stopGuard: stopGuard,
            onStop: stopAction,
            voice: MinimalCapsuleVoiceConfig(
                canEdit: true,
                releaseTitle: { voiceReleaseTitle },
                context: { voiceContext },
                onFinished: voiceFinished,
                onSwitchToTalkBar: {
                    talkBar = true
                    VoiceSettings.shared.preferences.talkBar = true
                }
            ),
            callbacks: callbacks,
            onSend: { Task { await send() } }
        )
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 6)
    }

    private func openModelPicker() { showModels = true }

    private func stop() {
        guard let id, running, !acting, !stopGuard.stopGuarded else { return }
        var input: [String: JSONValue] = ["chatId": .string(id)]
        if let turn = page?.activeTurnId { input["turnId"] = .string(turn) }
        Task { await run("stop", .object(input)) }
    }

    private var canSend: Bool {
        let bound = id == nil || selectedModelID != nil
        return draftScope == draft.scope && DailyChatStore.supported(store) && !acting && !importing && !running
            && page?.snapshot.cannotSend == nil && (id == nil || page != nil)
            && (draft.hasContent || !draft.images.isEmpty)
            && (!bound || selectedModel?.isSelectable == true) && (draft.images.isEmpty || supportsImages)
    }

    private var modelPicker: some View {
        NavigationStack {
            List {
                if let error { ErrorText(text: error) }
                if loadingModels { ProgressView() }
                if let model = selectedModel, model.capabilities.supportsEffort, !model.capabilities.supportedEfforts.isEmpty {
                    Picker("推理强度", selection: $effort) {
                        ForEach(["auto"] + model.capabilities.supportedEfforts.filter { $0 != "auto" }, id: \.self) {
                            Text(Self.effortName($0)).tag($0)
                        }
                    }.disabled(acting || running)
                }
                if supportsPermissions {
                    Picker("权限", selection: Binding(get: { permission }, set: { permissionOverride = $0 })) {
                        Text("只读").tag("read-only")
                        Text("逐项批准").tag("approve-each")
                    }.disabled(acting || running)
                }
                ForEach(Array(Set(models.map(\.providerLabel))).sorted(), id: \.self) { label in
                    Section(label) {
                        ForEach(models.filter { $0.providerLabel == label }) { model in
                            Button {
                                selectedModelID = model.id
                                effort = model.binding["effort"].string ?? "auto"
                            } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(model.label).foregroundStyle(.primary)
                                        if let reason = model.unavailableReason { Text(reason).font(.caption).foregroundStyle(.secondary) }
                                    }
                                    Spacer()
                                    Text(model.statusLabel).font(.caption).foregroundStyle(model.status == "candidate" ? .orange : .secondary)
                                    if selectedModel?.id == model.id { Image(systemName: "checkmark").foregroundStyle(Color.accentColor) }
                                }
                            }.disabled(!model.isSelectable || acting || running)
                        }
                    }
                }
            }
            .navigationTitle("模型与权限").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("刷新模型", systemImage: "arrow.clockwise") { modelRefresh += 1 }
                }
                ToolbarItem(placement: .confirmationAction) { Button("完成") { showModels = false } }
            }
            .refreshable { modelRefresh += 1 }
        }
    }

    private static func effortName(_ value: String) -> String {
        ["auto": "自动", "none": "无", "minimal": "极低", "low": "低", "medium": "中",
         "high": "高", "xhigh": "极高", "max": "最高"][value] ?? value
    }

    private struct ModelRequest: Equatable {
        let connection: UUID
        let client: ObjectIdentifier?
        let supported: Bool
        let refresh: Int
    }

    private func loadModels() async {
        let connection = store.connectionGeneration
        let force = modelConnection == connection && modelRefresh != lastModelRefresh
        lastModelRefresh = modelRefresh
        if modelConnection != connection {
            models = []
            modelConnection = connection
        }
        guard DailyChatStore.supported(store), let key = store.macClient?.pairingCacheKey else {
            models = []
            loadingModels = false
            return
        }
        let cache = ModelCatalogCache.shared
        if let rows = cache.cached(for: key)?.dailyModels, !rows.isEmpty {
            models = rows
            if !force && cache.isFresh(for: key) { loadingModels = false; return }
        }
        loadingModels = models.isEmpty
        defer { if !Task.isCancelled { loadingModels = false } }
        do {
            try await cache.readSnapshots(for: key, store: store, refresh: force) { entry in
                guard !entry.dailyModels.isEmpty else { return }
                models = entry.dailyModels
                loadingModels = false
            }
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }

    private func resetConversation() {
        timeline = DailyChatTimeline()
        presentationCache = DailyChatPresentationCache()
        scrollHUD = DailyChatScrollHUDState()
        answerError = nil
        artifactRetry = nil
        scrollCommand = nil
        visibleReplySeq = nil
        consumedReplySeq = -1
    }

    private func syncPresentationAndPrewarm() {
        presentationCache.update(events: timeline.events, status: effectiveStatus, activeTurn: page?.snapshot.activeTurn,
                                 lastTurn: page?.snapshot.lastTurn, cwd: page?.workingDirectory,
                                 images: timeline.images, modelFallback: modelFallback, language: lang,
                                 allowsProceed: page?.snapshot.cannotSend == nil && page?.snapshot.queuedMessages?.isEmpty != false)
        prewarm()
    }

    private func prewarm() {
        let sources = presentationCache.prewarmSources(dark: palette.dark, hybridOnly: true)
        if !sources.isEmpty {
            ChatMarkdownCache.shared.prewarmWindow(sources: sources, dark: palette.dark, priority: .utility, mode: .markdownOnly)
        }
    }

    private func refresh() async {
        guard let id, !Task.isCancelled else { return }
        let generation = store.connectionGeneration
        await refreshQueue.run {
            guard self.id == id, store.connectionGeneration == generation else { return }
            await fetchPage(id: id, generation: generation)
        }
    }

    private func fetchPage(id: String, generation: UUID) async {
        loading.fetching = true
        defer { loading.fetching = false }
        let instance = store.remoteInstanceID
        let replySeq = summary?.unread == true ? summary?.lastReplySeq : nil
        var input: [String: JSONValue] = ["chatId": .string(id), "limit": 60, "includeImages": true]
        if let currentPage = timeline.page, currentPage.chatId == id {
            input["sinceVersion"] = .number(Double(currentPage.snapshotVersion))
        }
        let cachedImages = timeline.cachedImageEventIDs
        if !cachedImages.isEmpty {
            input["excludeImageEventIds"] = .array(cachedImages.map(JSONValue.string))
        }
        do {
            let poll = try await store.command("daily-chat:snapshot", input: .object(input), as: DailyChatPollResponse.self)
            guard !Task.isCancelled, generation == store.connectionGeneration, self.id == id, instance == store.remoteInstanceID else { return }
            switch poll {
            case .unchanged(let chat, _, let latestReplySeq):
                guard chat == id else { return }
                fetchError = nil
                if page?.snapshot.events.contains(where: { $0.kind == "assistant" }) == true
                    || timeline.history.contains(where: { $0.kind == "assistant" }) {
                    visibleReplySeq = latestReplySeq
                }
                if scrollHUD.atBottom, !presentationCache.rows.isEmpty { await markVisibleRead() }
            case .updated(let updated):
                guard updated.chatId == id, updated.snapshotVersion >= (page?.snapshotVersion ?? 0) else { return }
                timeline.update(updated)
                syncPresentationAndPrewarm()
                fetchError = nil
                if updated.snapshot.events.contains(where: { $0.kind == "assistant" }) {
                    visibleReplySeq = updated.lastReplySeq ?? replySeq
                }
                if scrollHUD.atBottom, !updated.snapshot.events.isEmpty { await markVisibleRead() }
            }
        } catch { if !Task.isCancelled, self.id == id, generation == store.connectionGeneration, instance == store.remoteInstanceID { fetchError = error.localizedDescription } }
    }

    private func earlier() async {
        guard let id, let cursor = timeline.earlierCursor, !loading.paging, !loading.fetching else { return }
        let generation = store.connectionGeneration
        await refreshQueue.run { await fetchEarlier(id: id, cursor: cursor, generation: generation) }
    }

    private func fetchEarlier(id: String, cursor: String, generation: UUID) async {
        let firstEventID = timeline.history.first?.id ?? page?.snapshot.events.first?.id
        let previousAnchor = presentationCache.rows.first?.id
        let instance = store.remoteInstanceID
        loading.paging = true
        scrollHUD.jump(follow: false)
        defer { loading.paging = false }
        var input: [String: JSONValue] = [
            "chatId": .string(id), "beforeCursor": .string(cursor), "limit": 60, "includeImages": true
        ]
        let cachedImages = timeline.cachedImageEventIDs
        if !cachedImages.isEmpty {
            input["excludeImageEventIds"] = .array(cachedImages.map(JSONValue.string))
        }
        do {
            let older = try await store.command("daily-chat:snapshot", input: .object(input), as: DailyChatPage.self)
            guard !Task.isCancelled, generation == store.connectionGeneration, self.id == id, store.remoteInstanceID == instance else { return }
            guard timeline.prepend(older, cursor: cursor) else {
                fetchError = "对话正在更新，请稍后再加载历史。"
                return
            }
            syncPresentationAndPrewarm()
            fetchError = nil
            if let firstEventID, let previousAnchor {
                let historyAnchor = presentationCache.eventToRowKey[firstEventID]
                if let historyAnchor { scrollCommand = .preserve(previousID: previousAnchor, id: historyAnchor) }
            }
        } catch { if !Task.isCancelled, self.id == id, generation == store.connectionGeneration, instance == store.remoteInstanceID { fetchError = error.localizedDescription } }
    }

    private func markVisibleRead() async {
        guard phase == .active, scrollHUD.atBottom, scrollHUD.following, !showModels, !showPromote,
              let id, let seq = visibleReplySeq, seq > (summary?.readReplySeq ?? 0), seq > consumedReplySeq, !reading else { return }
        reading = true
        defer { reading = false }
        do {
            let payload = try await store.command(
                "daily-chat:mark-read",
                input: ["chatId": .string(id), "readReplySeq": .number(Double(seq))],
                as: DailyChatStore.MutationPayload.self
            )
            chats.apply(payload, store: store)
            consumedReplySeq = seq
        } catch {
            // Keep the previous watermark so a transient network failure can be retried on the next poll.
        }
    }

    private func send(expectedRevision: Int? = nil) async {
        if let expectedRevision, draft.revision != expectedRevision { return }
        let route = coordinator.chatPathID
        guard canSend else { return }
        stopGuard.arm()
        let submittedDraft = draft.text
        let submittedImages = draft.images
        var input: [String: JSONValue] = ["text": .string(submittedDraft)]
        if !submittedImages.isEmpty { input["images"] = .array(submittedImages.map(\.payload)) }
        if let id { input["chatId"] = .string(id) }
        if let model = selectedModel, id == nil || selectedModelID != nil || effort != (summary?.binding["effort"].string ?? "auto") {
            input["binding"] = model.binding(effort: effort)
        }
        if supportsPermissions, id == nil || permissionOverride != nil {
            input["permission"] = .string(permission)
        }
        let connection = store.connectionGeneration
        let submission = DailyChatSubmission(scope: draftScope, revision: draft.revision, payload: input, retry: retryMessage)
        let drafts = DraftPersistenceHelper.shared
        drafts.beginSubmission(submission)
        defer { drafts.endSubmission(submission) }
        retryMessage = submission
        let pending = DailyPendingMessage(submission, connection: connection, instance: store.remoteInstanceID)
        pendingMessage = pending
        defer { if pendingMessage?.id == pending.id { pendingMessage = nil } }
        var dispatched = false
        acting = true; error = nil
        defer { acting = false }
        do {
            let request = submission.request
            let size = try await Task.detached { try JSONEncoder().encode(request).count }.value
            guard size < 980_000 else { throw MacError.server("消息与图片合计过大，请减少附件或缩短内容。") }
            guard !Task.isCancelled, retryMessage == submission,
                  pending.matches(scope: draftScope, connection: store.connectionGeneration,
                                  instance: store.remoteInstanceID) else { return }
            dispatched = true
            let result = try await store.command(
                id == nil ? "daily-chat:create-and-send" : "daily-chat:send",
                input: request, as: DailyChatStore.MutationPayload.self
            )
            guard pending.matches(scope: draftScope, connection: store.connectionGeneration,
                                  instance: store.remoteInstanceID) else { return }
            guard let returnedChat = result.chat,
                  pending.accepts(chatID: returnedChat.id, echo: result.clientMessageId)
            else { throw MacError.invalidResponse }
            if pendingMessage?.id == pending.id { pendingMessage = nil }
            chats.apply(result, store: store)
            retryMessage = nil
            guard submittedDraft == draft.text, submittedImages == draft.images,
                  submission.canClear(scope: draftScope, revision: draft.revision, payload: input,
                                      echoedMessageID: result.clientMessageId),
                  drafts.clearSubmittedDraft(submission) else {
                error = "上一条消息已发送，已保留当前编辑的草稿。"
                if id != nil { await refresh() }
                return
            }
            draft.bind(draftScope, record: nil)
            if id == nil {
                createdID = returnedChat.id
                coordinator.createdDailyChat(returnedChat.id, replacing: route)
            }
            scrollHUD.jump(follow: true)
            selectedModelID = nil; permissionOverride = nil
            effort = models.first { $0.matches(returnedChat.binding) }?.variantEffort(for: returnedChat.binding["model"].string)
                ?? returnedChat.binding["effort"].string ?? "auto"
            await refresh()
        } catch {
            guard retryMessage == submission,
                  pending.matches(scope: draftScope, connection: store.connectionGeneration,
                                  instance: store.remoteInstanceID) else { return }
            self.error = DailyPendingMessage.failureMessage(error, dispatched: dispatched)
        }
    }

    private func answer(_ submission: ChatInteractionSubmission, chatID: String) async {
        guard !acting, id == chatID, let snapshot = page?.snapshot, let prompt = snapshot.prompt,
              let request = submission.dailyRequest(chatID: chatID, prompt: prompt, agent: snapshot.agent) else { return }
        let scope = draftScope
        let generation = store.connectionGeneration
        let instance = store.remoteInstanceID
        func isCurrent() -> Bool {
            !Task.isCancelled && draftScope == scope && store.connectionGeneration == generation &&
                store.remoteInstanceID == instance && page?.snapshot.prompt == prompt
        }
        acting = true
        answerError = nil
        defer { acting = false }
        if request.needsApproval {
            guard await BiometricSecurityManager.shared.authenticateForApproval(
                reason: lang.t("Authenticate to approve this remote action", zh: "验证身份以批准远程操作")
            ) else { return }
        }
        guard isCurrent() else { return }
        do {
            _ = try await store.command(request.command, input: request.input)
            if isCurrent() { await refresh() }
        } catch {
            guard isCurrent() else { return }
            answerError = submission.interaction.containsSecret
                ? lang.t("Submission failed. Try again.", zh: "提交失败，请重试。") : error.localizedDescription
        }
    }

    /// Artifact actions have their own idempotency key and never consume the composer draft.
    private func proceed(_ artifact: ChatArtifactModel) async throws {
        guard let id, !acting, !running, presentationCache.canProceed,
              case .artifact(_, _, let current) = presentationCache.block(for: "artifact:" + artifact.id),
              current == artifact else { throw MacError.invalidResponse }
        let payload: [String: JSONValue] = [
            "chatId": .string(id),
            "text": .string(ChatArtifactCardView.proceedMessage(artifact, zh: lang.isChinese))
        ]
        let submission = DailyChatSubmission(scope: draftScope, revision: 0, payload: payload,
                                             retry: artifactRetry?.artifact == artifact ? artifactRetry?.submission : nil)
        let pending = DailyPendingMessage(submission, connection: store.connectionGeneration, instance: store.remoteInstanceID)
        artifactRetry = (artifact, submission)
        acting = true
        stopGuard.arm()
        defer { acting = false }
        let result = try await store.command("daily-chat:send", input: submission.request, as: DailyChatStore.MutationPayload.self)
        guard pending.matches(scope: draftScope, connection: store.connectionGeneration, instance: store.remoteInstanceID),
              let chat = result.chat, pending.accepts(chatID: chat.id, echo: result.clientMessageId) else {
            throw MacError.invalidResponse
        }
        artifactRetry = nil
        chats.apply(result, store: store)
        scrollHUD.jump(follow: true)
        await refresh()
    }

    private func recover(_ id: String, _ turn: String, action: String) async {
        await run("recover", ["chatId": .string(id), "turnId": .string(turn), "action": .string(action)], updatesSummary: true)
    }

    private func run(_ action: String, _ input: JSONValue, updatesSummary: Bool = false) async {
        guard !acting else { return }
        acting = true; error = nil
        defer { acting = false }
        do {
            if updatesSummary {
                let payload = try await store.command("daily-chat:" + action, input: input, as: DailyChatStore.MutationPayload.self)
                chats.apply(payload, store: store)
            } else {
                _ = try await store.command("daily-chat:" + action, input: input)
            }
            await refresh()
        } catch { self.error = error.localizedDescription }
    }

    private func importImages(_ items: [PhotosPickerItem]) async {
        defer { picked = []; importing = false }
        error = nil
        let targetScope = draftScope
        let key = DraftKey.scoped(.daily, targetScope)
        for item in items.prefix(max(0, 8 - draft.images.count)) {
            let capturedRevision = draft.revision
            let capturedStoreRevision = DraftPersistenceHelper.shared.revision(for: key)
            do {
                guard let data = try await item.loadTransferable(type: Data.self) else { throw MacError.invalidResponse }
                let encoded = await Task.detached(priority: .userInitiated) {
                    DailyChatPhotos.jpeg(data)?.base64EncodedString()
                }.value
                guard let encoded else { throw MacError.invalidResponse }
                let image = DailyChatImage(name: "image-\(draft.images.count + 1).jpg", mimeType: "image/jpeg", data: encoded)
                await draft.appendImportedImage(
                    image,
                    for: targetScope,
                    expectedRevision: capturedRevision,
                    expectedStoreRevision: capturedStoreRevision,
                    maxCount: 8
                )
            } catch { self.error = "有图片无法读取或压缩，请重新选择。" }
        }
    }
}

private struct DailyChatJumpOverlay: View {
    let cache: DailyChatPresentationCache
    let scrollHUD: DailyChatScrollHUDState
    let onJump: (ChatFeedScrollCommand) -> Void

    var body: some View {
        let current = scrollHUD.atBottom ? cache.turns.count - 1 : scrollHUD.readingRowID.flatMap { cache.turnByRow[$0] } ?? 0
        ZStack(alignment: .bottom) {
            ChatTurnRailView(turns: cache.turns, currentTurnIndex: current) { turn in
                scrollHUD.jump(follow: false)
                onJump(.item(turn.anchorRowKey, animated: !UIAccessibility.isReduceMotionEnabled))
            }
            if !scrollHUD.atBottom || !scrollHUD.following {
                ChatJumpToLatestPill {
                    scrollHUD.jump(follow: true)
                    onJump(.bottom(animated: true))
                }.accessibilityIdentifier("dailyChat.latest")
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
    }
}

private struct DailyChatDock: View {
    let page: DailyChatPage
    let acting: Bool
    let error: String?
    let height: CGFloat
    let onRecover: (String, String) -> Void
    let onSubmit: (ChatInteractionSubmission) -> Void
    @Environment(\.openURL) private var openURL

    var body: some View {
        let snapshot = page.snapshot
        let plan = snapshot.plan ?? []
        let queue = snapshot.queuedMessages ?? []
        let compact = snapshot.prompt != nil
        if compact || !plan.isEmpty || !queue.isEmpty || page.recoveryTurnId != nil ||
            snapshot.turnDiff?.unifiedDiff.isEmpty == false {
            ChatCappedScroll(limit: max(120, min(560, height - 152)), showsCardShadows: true) {
                VStack(spacing: 6) {
                    ChatTurnDiffPanelView(turnDiff: snapshot.turnDiff, compact: compact).equatable()
                    if !plan.isEmpty { ChatPlanDockView(plan: plan, compact: compact) }
                    if !queue.isEmpty {
                        ChatQueueBarView(items: queue.map(ChatQueueBarView.Item.init),
                                         paused: snapshot.queuePaused == true, pauseReason: snapshot.queuePauseReason)
                    }
                    if let turn = page.recoveryTurnId {
                        DailyChatRecoveryCardV2(recovery: snapshot.recovery, reason: snapshot.reason, disabled: acting,
                                                onRetry: { onRecover(turn, "retry") },
                                                onDismiss: { onRecover(turn, "dismiss") })
                    }
                    if let prompt = snapshot.prompt {
                        ChatInteractionDockView(
                            interaction: ChatInteractionNormalizer.normalize(dailyPrompt: prompt, agent: snapshot.agent),
                            pendingCount: snapshot.pendingPromptCount ?? 0, busy: acting, error: error,
                            onSubmit: onSubmit,
                            onOpenFile: { if let url = ChatLink.fileURL($0) { openURL(url) } }
                        ).id(prompt.id)
                    }
                }.padding(.horizontal, 12).padding(.vertical, 6)
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
        }
    }
}

private enum DailyChatPhotos {
    static nonisolated func jpeg(_ data: Data) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        for size in [1600, 1100, 800, 500, 320] {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: size
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { continue }
            for quality in [0.82, 0.64, 0.46] {
                let bytes = NSMutableData()
                guard let output = CGImageDestinationCreateWithData(bytes, "public.jpeg" as CFString, 1, nil) else { return nil }
                CGImageDestinationAddImage(output, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
                if CGImageDestinationFinalize(output), bytes.length <= 84_000 { return bytes as Data }
            }
        }
        return nil
    }
}
