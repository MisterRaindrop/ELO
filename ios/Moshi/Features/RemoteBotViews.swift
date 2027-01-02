import SwiftUI
import os
import MoshiCore
import UniformTypeIdentifiers
import CryptoKit

struct RemoteBotList: View {
    var query = ""
    var open: (String) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    private var monitor: BotMonitor { BotMonitor.shared }

    var body: some View {
        let conversations = conversations
        Section {
            if !store.capabilities.contains("mobile:bot-snapshot") {
                ContentUnavailableView("Mac Bot 尚未接入", systemImage: "desktopcomputer",
                    description: Text("需要更新 Mac 端 ELO 的手机连接服务，Bot 列表和消息才会从 Mac 同步。"))
            } else if conversations.isEmpty {
                if monitor.isSyncing && monitor.lastSyncedAt == nil {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("正在同步 Bot…").font(.subheadline).foregroundStyle(palette.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.vertical, 24)
                    .listRowBackground(palette.background)
                } else {
                    ContentUnavailableView(query.isEmpty ? "还没有 Bot" : "没有匹配结果", systemImage: "bubble.left.and.bubble.right",
                        description: Text(query.isEmpty ? "点右上角 + 创建 Bot。创建后会保存在 Mac。" : "换一个关键词试试。"))
                }
            }
            ForEach(conversations) { item in
                Button { open(item.id) } label: {
                    BotListRow(name: item.name, preview: item.preview, status: item.status, time: item.time) {
                        if item.group {
                            Image(systemName: "person.2.fill").font(.system(size: 18)).foregroundStyle(.white)
                                .frame(width: 46, height: 46).background(Color(hex: 0x4b49d6), in: Circle())
                        } else { BotAvatar(bot: item.bot) }
                    }
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("remoteBot.\(item.id)").listRowBackground(palette.card)
            }
            if let error = monitor.error, store.connectionError == nil {
                BotSyncStatusRow(
                    hasCachedContent: !conversations.isEmpty,
                    isSyncing: monitor.isSyncing,
                    lastSyncedAt: monitor.lastSyncedAt,
                    diagnostic: monitor.diagnosticError ?? error,
                    retry: { Task { await monitor.poll(store) } }
                )
                .listRowBackground(palette.background)
            }
        }
        .listSectionSeparator(.hidden)
        .task { await monitor.poll(store) }
    }

    private struct Entry: Identifiable {
        let id: String; let name: String; let preview: String; let updatedAt: String
        var group = false; var bot: JSONValue = [:]; var status: BotMonitor.Status = .idle; var time = ""
        var waiting: Bool { if case .needsYou = status { true } else { false } }
    }
    /// Bots waiting for you first, then the newest conversation.
    private var conversations: [Entry] {
        let snapshot = monitor.snapshot
        var bots: [String: JSONValue] = [:]
        for bot in snapshot["bots"].array {
            if let id = bot["id"].string { bots[id] = bot }
        }
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return snapshot["conversations"].array.compactMap { conversation -> Entry? in
            let kind = conversation["kind"].string
            guard kind == "direct" || kind == "group" else { return nil }
            guard let id = conversation["id"].string else { return nil }
            let member = conversation["memberIds"].array.first?.string
            let bot = kind == "direct" ? member.flatMap { bots[$0] } : nil
            let name = kind == "group" ? (conversation["name"].string ?? "群聊") : bot?["name"].string ?? conversation["name"].string ?? "Bot"
            let preview = BotMonitor.lastMessage(in: conversation) ?? bot?["responsibility"].string ?? "开始聊天"
            guard needle.isEmpty || name.localizedCaseInsensitiveContains(needle) || preview.localizedCaseInsensitiveContains(needle) else { return nil }
            let updatedAt = conversation["updatedAt"].string ?? ""
            return Entry(id: id, name: name, preview: preview, updatedAt: updatedAt, group: kind == "group",
                         bot: bot ?? ["id": .string(id), "name": .string(name)], status: monitor.status(of: id),
                         time: BotListTime.date(updatedAt).map { BotListTime.label($0) } ?? "")
        }.sorted { $0.waiting != $1.waiting ? $0.waiting : $0.updatedAt > $1.updatedAt }
    }
}

struct RemoteBotContactPicker: View {
    var open: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        List { RemoteBotList(open: open) }
            .navigationTitle("选择 Bot").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } } }
    }
}

struct NewRemoteBotView: View {
    var onCreated: (String) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var responsibility = ""
    @State private var hostID = ""
    @State private var operationID = UUID().uuidString.lowercased()
    @State private var working = false
    @State private var error: String?

    var body: some View {
        Form {
            Section("Bot") {
                TextField("名称，例如代码助手", text: $name).accessibilityIdentifier("remoteBot.name")
                TextField("职责（可选）", text: $responsibility, axis: .vertical).lineLimit(2...4)
            }
            Section {
                Picker("主机", selection: $hostID) {
                    Text("每次选择").tag("")
                    ForEach(store.snapshot.hosts) { host in Text(host.name).tag(host.id) }
                }
            } header: { Text("默认执行主机") } footer: { Text("Bot 保存在 Mac。打开 Bot 就进入它的固定单聊；关联任务或会话可在聊天页的 + 中设置。") }
            if let error { ErrorText(text: error) }
        }
        .navigationTitle("新建 Bot").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(working) }
            ToolbarItem(placement: .confirmationAction) {
                Button(working ? "创建中" : "创建") { Task { await create() } }
                    .disabled(working || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !store.capabilities.contains("mobile:bot-create"))
                    .accessibilityIdentifier("remoteBot.create")
            }
        }
    }

    private func create() async {
        guard !working else { return }
        working = true; error = nil; defer { working = false }
        var draft: [String: JSONValue] = [
            "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines)),
            "responsibility": .string(responsibility), "environment": .string("Mac"),
            "avatar": .string("sparkles"), "avatarKind": .string("symbol"),
        ]
        if !hostID.isEmpty { draft["runHostId"] = .string(hostID); draft["hostIds"] = [.string(hostID)] }
        do {
            let result = try await store.command("mobile:bot-create", input: ["operationId": .string(operationID), "draft": .object(draft)])
            guard let id = result["conversation"]["id"].string else { throw MacError.invalidResponse }
            onCreated(id)
        } catch { self.error = "创建结果未确认。请先查看 Mac 的 Bot 列表；若没有出现，再点创建重试。\n\(error.localizedDescription)" }
    }
}

@MainActor private final class RemoteBotDraftStore {
    static let shared = RemoteBotDraftStore()
    struct Entry: Equatable {
        var text = ""
        var attachments: [JSONValue] = []
        var replyTo: String?
    }
    private var entries: [String: Entry] = [:]

    private func storageKey(pairingKey: String, conversationID: String) -> String {
        "\(pairingKey)|\(conversationID)"
    }

    func load(pairingKey: String, conversationID: String) -> Entry {
        entries[storageKey(pairingKey: pairingKey, conversationID: conversationID)] ?? Entry()
    }

    func save(_ entry: Entry, pairingKey: String, conversationID: String) {
        let key = storageKey(pairingKey: pairingKey, conversationID: conversationID)
        if entry.text.isEmpty && entry.attachments.isEmpty && entry.replyTo == nil {
            entries.removeValue(forKey: key)
        } else {
            entries[key] = entry
        }
    }
}

struct RemoteBotConversationView: View {
    let conversationID: String
    @Environment(WorkspaceStore.self) private var store
    var body: some View {
        RemoteBotChat(conversationID: conversationID)
            .id(ChatIdentity(conversation: conversationID, connection: store.connectionGeneration))
    }
    private struct ChatIdentity: Hashable {
        let conversation: String
        let connection: UUID
    }

    /// "Claude Opus 4.7" → "Opus 4.7", "GPT-5.6 Codex" → "5.6", "Mac 默认模型" → "默认".
    static func shortModelName(_ name: String) -> String {
        if name.contains("默认") { return "默认" }
        let words = name.replacingOccurrences(of: "GPT-", with: "", options: .caseInsensitive)
            .split(separator: " ").filter { !["claude", "codex", "openai"].contains($0.lowercased()) }
        let short = words.prefix(2).joined(separator: " ")
        return short.isEmpty ? name : String(short.prefix(8))
    }
    static let effortNames = ["auto": "自动", "none": "无", "minimal": "极低", "low": "低", "medium": "中", "high": "高", "xhigh": "极高", "max": "最高"]
}

private struct RemoteBotChat: View {
    let conversationID: String
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.scenePhase) private var scenePhase
    @State private var snapshot: JSONValue = [:]
    @State private var timeline = BotMessageTimeline()
    @State private var scroll = BotScrollState()
    @State private var scrollCommand: ChatFeedScrollCommand?
    @State private var context = BotCardContext()
    @State private var modelOptions: [JSONValue] = []
    @State private var draft = ChatComposerDraft()
    @State private var attachments: [JSONValue] = []
    @State private var picker: BotResourceKind?
    @State private var importingFile = false
    @State private var sending = false
    @State private var error: String?
    @State private var refreshError: String?
    @State private var refreshDiagnosticError: String?
    @State private var refreshQueue = ChatRefreshQueue()
    private struct PollKey: Equatable {
        let phase: ScenePhase
        let events: Bool
        let supported: Bool
    }
    @State private var agentSessionID: String?
    @State private var showAgentTerminal = false
    @State private var agentTerminalScript: String?
    /// The waiting execution the next message answers.
    @State private var replyTo: String?
    @State private var loadingOlder = false
    @State private var acting = false
    @State private var editingBot = false
    @State private var confirmDelete = false
    @State private var photos = RecentPhotos()
    @State private var showImages = false
    @State private var uploadingImage = false
    @State private var showThreads = false
    @State private var openThread: String?
    /// The task picked in the list, opened once the list has closed.
    @State private var pendingThread: String?
    @Environment(\.dismiss) private var dismiss
    @FocusState private var draftFocused: Bool
    @State private var talkBar = VoiceSettings.shared.preferences.talkBar

    var body: some View {
        BotMessageCollectionView(
            messages: timeline.messages, context: context, senderNames: senderNames,
            actions: cardActions, busy: acting, isReplying: isReplying,
            canLoadEarlier: canPage && timeline.canLoadEarlier, loadingEarlier: loadingOlder,
            state: scroll, contextSignature: context.signature,
            onLoadEarlier: { Task { await loadOlder() } }, scrollCommand: scrollCommand,
            onScrollCommandConsumed: { scrollCommand = .bottom(animated: true) }
        )
        .onTapGesture { draftFocused = false }
        .onChange(of: canPage) { _, _ in updateCards() }
        .overlay(alignment: .bottomTrailing) {
            if canAttachImages, let asset = photos.suggestion {
                RecentPhotoSuggestion(asset: asset, pick: { photos.dismissSuggestion(); attachImage { try await RecentPhotos.file(for: asset) } },
                                      dismiss: { photos.dismissSuggestion() })
                    .padding(.trailing, 10).padding(.bottom, 8)
                    .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: photos.suggestion?.localIdentifier)
        .background(palette.background)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                let maxWidth = SessionTitleView.maxTitleWidth(containerWidth: HoldToTalkButton.screenSize.width, trailingButtonCount: 1)
                HStack(spacing: 8) {
                    if isGroup {
                        Image(systemName: "person.2.fill").font(.system(size: 13)).foregroundStyle(.white)
                            .frame(width: 30, height: 30).background(Color(hex: 0x4b49d6), in: Circle())
                            .fixedSize()
                            .layoutPriority(1)
                    } else {
                        BotAvatar(bot: bot, size: 30)
                            .fixedSize()
                            .layoutPriority(1)
                    }
                    VStack(alignment: .leading, spacing: 1) {
                        Text(thread?["title"].string ?? botName)
                            .font(.headline)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        switch BotMonitor.shared.status(of: conversationID) {
                        case .idle: EmptyView()
                        case let status: BotStatusLabel(status: status)
                        }
                    }
                }
                .frame(minWidth: 0, maxWidth: maxWidth)
                .clipped()
                .accessibilityElement(children: .combine).accessibilityIdentifier("remoteBot.title")
            }
            ToolbarItem(placement: .topBarTrailing) { optionsMenu }
        }
        .safeAreaInset(edge: .bottom) { composer }
        .chatLinkPreviews(workingDirectory: linkDirectory)
        .task(id: PollKey(phase: scenePhase, events: store.isEventStreamConnected,
                          supported: store.capabilities.contains("mobile:bot-snapshot"))) {
            guard scenePhase == .active, store.capabilities.contains("mobile:bot-snapshot") else { return }
            while !Task.isCancelled {
                await refresh(pollSnapshot: false)
                let seconds = store.isEventStreamConnected ? 30 : (isReplying || !activeExecutions.isEmpty ? 2 : 6)
                try? await Task.sleep(for: .seconds(seconds))
            }
        }
        .onChange(of: store.botEventVersion) { _, _ in
            guard scenePhase == .active else { return }
            Task { await refresh(pollSnapshot: false) }
        }
        .onChange(of: BotMonitor.shared.botRevision, initial: true) { _, _ in
            if BotMonitor.shared.matches(store) {
                snapshot = BotMonitor.shared.snapshot
                updateCards()
            }
        }
        .task(id: store.connectionGeneration) {
            modelOptions = []
            try? await store.readBotModelSnapshots { modelOptions = $0 }
        }
        .onAppear {
            talkBar = VoiceSettings.shared.preferences.talkBar
            restoreSavedComposerState()
            BotMonitor.shared.openConversationID = conversationID
            Task { await BotMonitor.shared.requestPermission() }
        }
        .onChange(of: draft.text) { _, _ in persistComposerState() }
        .onChange(of: attachments) { _, _ in persistComposerState() }
        .onChange(of: replyTo) { _, _ in persistComposerState() }
        .onChange(of: store.remoteInstanceID) { old, new in
            guard old != new else { return }
            // Reset volatile remote state when Mac restarts, while preserving unsent draft & attachments.
            snapshot = [:]
            timeline = BotMessageTimeline()
            context = BotCardContext()
            refreshError = nil
            refreshDiagnosticError = nil
            loadingOlder = false
            sending = false
            acting = false
            Task { await refresh(pollSnapshot: true) }
        }
        .onChange(of: talkBar) { _, talk in draftFocused = !talk }
        .onDisappear {
            persistComposerState()
            if BotMonitor.shared.openConversationID == conversationID { BotMonitor.shared.openConversationID = nil }
        }
        .sheet(isPresented: $editingBot) {
            NavigationStack { BotEditView(bot: bot, conversation: conversation, isGroup: isGroup) { await refresh() } }
        }
        .confirmationDialog(isGroup ? "删除这个群聊？" : "删除这个 Bot？", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("删除", role: .destructive) {
                Task {
                    do {
                        if isGroup { _ = try await store.command("mobile:bot-conversation-delete", input: ["id": .string(conversationID)]) }
                        else { _ = try await store.command("mobile:bot-delete", input: ["id": .string(bot["id"].string ?? "")]) }
                        dismiss()
                    } catch { self.error = error.localizedDescription }
                }
            }
        } message: { Text("会从 Mac 上删除。有正在进行的任务时，Mac 会拒绝删除。") }
        .sheet(isPresented: $showImages) {
            NavigationStack {
                RecentPhotoSheet(photos: photos, pick: { asset in photos.markUsed(asset); attachImage { try await RecentPhotos.file(for: asset) } },
                                 pickFile: { file in attachImage { file } })
            }.presentationDetents([.medium, .large])
        }
        .task(id: scenePhase) { if scenePhase == .active && canAttachImages { await photos.refreshSuggestion() } }
        .task(id: canAttachImages) { if canAttachImages { await photos.watchScreenshots() } }
        .sheet(item: $picker) { kind in
            NavigationStack {
                if canLinkTasks && (kind == .task || kind == .stage) {
                    TaskLinkPicker(columns: kind == .stage, tasks: store.snapshot.tasks, stages: store.snapshot.stages,
                                   linked: Set(threads.compactMap { $0["taskId"].string }), max: max(0, 50 - threads.count)) { ids in
                        _ = try await store.command("mobile:bot-link-tasks", input: ["conversationId": .string(conversationID), "taskIds": .array(ids.map { .string($0) })])
                        await refresh()
                    }
                } else { resourcePicker(kind) }
            }.presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showThreads, onDismiss: { openThread = pendingThread; pendingThread = nil }) {
            NavigationStack {
                TaskThreadList(threads: threads, open: { id in pendingThread = id; showThreads = false },
                               review: { id, action in act("mobile:bot-thread-review", ["threadId": .string(id), "action": .string(action)]) },
                               unlink: { id in act("mobile:bot-unlink-thread", ["threadId": .string(id)]) })
            }.presentationDetents([.medium, .large])
        }
        .navigationDestination(item: $openThread) { id in RemoteBotConversationView(conversationID: id) }
        .sheet(isPresented: Binding(get: { agentSessionID != nil }, set: { if !$0 { agentSessionID = nil } })) {
            NavigationStack {
                if let id = agentSessionID {
                    SessionChatView(sessionID: id, onRunProjectScript: { command in
                        agentTerminalScript = command
                        showAgentTerminal = true
                    }, onOpenLaunchedThread: { sessionID, launchError in
                        agentSessionID = nil
                        MoshiDeepLinkRouter.shared.enqueueLaunchedSession(id: sessionID, launchError: launchError)
                    }) {
                        agentTerminalScript = nil
                        showAgentTerminal = true
                    }
                    .navigationDestination(isPresented: $showAgentTerminal) {
                        LiveTerminalScreen(sessionID: id, store: store, projectCommand: agentTerminalScript)
                    }
                }
            }
            .onDisappear { showAgentTerminal = false }
        }
        .fileImporter(isPresented: $importingFile, allowedContentTypes: [.plainText, .sourceCode, .json]) { result in
            do {
                let url = try result.get(), scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                let data = try Data(contentsOf: url)
                guard data.count <= 20_000, let text = String(data: data, encoding: .utf8), !text.isEmpty else {
                    throw MacError.server("只能添加不超过 20 KB 的 UTF-8 文本文件")
                }
                attachments.append(["kind": "file", "id": .string(UUID().uuidString), "label": .string(url.lastPathComponent), "context": .string(text)])
                error = nil
            } catch { self.error = error.localizedDescription }
        }
    }

    /// A task's own chat takes its Bot, model and settings from the conversation it belongs to.
    private var thread: JSONValue? { snapshot["threads"].array.first { $0["id"].string == conversationID } }
    private var rootID: String { thread?["parentId"].string ?? conversationID }
    private var conversation: JSONValue { snapshot["conversations"].array.first { $0["id"].string == rootID } ?? [:] }
    private var linkDirectory: String? {
        let workspace = conversation["workspace"]
        return thread?["worktree"]["cwd"].string ?? workspace["worktree"]["cwd"].string ?? workspace["path"].string
    }
    /// This conversation's task threads, review queue first as the Mac orders them.
    private var threads: [JSONValue] { snapshot["threads"].array.filter { $0["parentId"].string == conversationID } }
    private var canLinkTasks: Bool { thread == nil && store.capabilities.contains("mobile:bot-link-tasks") }
    private var bot: JSONValue {
        let id = conversation["memberIds"].array.first?.string
        return snapshot["bots"].array.first { $0["id"].string == id } ?? [:]
    }
    private var botName: String { bot["name"].string ?? conversation["name"].string ?? "Bot" }
    private var matchingModel: JSONValue? {
        let selected = conversation["brainModel"].string ?? ""
        let candidates = modelOptions.filter { $0["provider"] == conversation["brainProvider"] }
        if selected.isEmpty { return candidates.first { $0["isDefault"].bool } }
        if let exact = candidates.first(where: { $0["id"].string == selected }) { return exact }
        return candidates.first { option in
            guard case .object(let variants) = option["variants"] else { return false }
            return variants.values.contains(.string(selected))
        }
    }

    private var modelName: String {
        let selected = conversation["brainModel"].string ?? ""
        if !selected.isEmpty { return matchingModel?["label"].string ?? selected }
        if conversation["brainProvider"].string == "claude" { return "Claude 默认模型" }
        return snapshot["defaultModelLabel"].string ?? "Codex"
    }
    /// The level the Mac will use; "auto" lets the Bot's brain choose.
    private var reasoningEffort: String { conversation["reasoningEffort"].string ?? "auto" }
    private var effortName: String {
        if reasoningEffort == "low" { return "轻度" }
        return RemoteBotConversationView.effortNames[reasoningEffort] ?? reasoningEffort
    }
    private var canAttachImages: Bool { store.capabilities.contains("mobile:bot-image-save") }
    /// The selected model's own effort list; an explicit empty array means no effort picker.
    private var supportedEfforts: [String] {
        if let model = matchingModel, case .array(let raw) = model["supportedEfforts"] {
            return ["auto"] + raw.compactMap(\.string).filter { $0 != "auto" }
        }
        return ["auto", "low", "medium", "high"]
    }
    private var isReplying: Bool { snapshot["replying"].array.contains { $0["conversationId"].string == conversationID } }

    private func updateCards() {
        context = BotCardContext(snapshot: snapshot, messages: timeline.messages, capabilities: store.capabilities)
    }

    // Older Macs may ignore beforeId and return the current window. The
    // timeline stops paging on zero progress without inventing a cursor.
    private var canPage: Bool { store.capabilities.contains("mobile:bot-messages") }
    private var isGroup: Bool { conversation["kind"].string == "group" }
    private var senderNames: [String: String] {
        Dictionary(uniqueKeysWithValues: snapshot["bots"].array.compactMap { bot in
            guard let id = bot["id"].string, let name = bot["name"].string else { return nil }
            return (id, name)
        })
    }
    private var activeExecutions: [JSONValue] {
        snapshot["executions"].array.filter { $0["conversationId"].string == conversationID && BotExecutionStrip.active.contains($0["state"].string ?? "") }
    }

    private var cardActions: BotCardActions {
        BotCardActions(
            confirmPlan: { id in act("mobile:bot-execution-action", ["id": .string(id), "action": "confirm"]) },
            cancel: { id in act("mobile:bot-execution-action", ["id": .string(id), "action": "cancel"]) },
            pause: { id in act("mobile:bot-execution-action", ["id": .string(id), "action": "pause"]) },
            resume: { id in act("mobile:bot-execution-action", ["id": .string(id), "action": "resume"]) },
            reply: { id in replyTo = id; draftFocused = true },
            confirmDone: { id in Task { await send(text: "确认完成", replyTo: id) } },
            decide: { approvalID, executionID, approve, always in
                var input: [String: JSONValue] = ["id": .string(executionID), "action": "approval", "approvalId": .string(approvalID), "approve": .bool(approve)]
                if always { input["always"] = true }
                let reason = approve
                    ? EloL10n.t("Authenticate to approve this Bot action", zh: "验证身份以批准 Bot 高危操作")
                    : nil
                act("mobile:bot-execution-action", .object(input), approvalReason: reason)
            },
            choose: { executionID, choiceID, options in
                act("mobile:bot-answer-choice", ["executionId": .string(executionID), "choiceId": .string(choiceID), "optionIds": .array(options.map { .string($0) })])
            },
            answerNative: { executionID, answers in
                act("mobile:bot-answer-question", ["executionId": .string(executionID), "answers": .object(answers.mapValues { .array($0.map { .string($0) }) })])
            },
            workOffer: { messageID, accept in act("mobile:bot-work-offer", ["messageId": .string(messageID), "accept": .bool(accept)]) },
            retryHandoff: { act("mobile:bot-handoff-retry", ["conversationId": .string(conversationID)]) },
            undoMemory: { id in act("mobile:bot-memory-undo", ["messageId": .string(id)]) })
    }
    /// Runs one card action on the Mac, then refreshes so the card reflects the Mac's state.
    private func act(_ command: String, _ input: JSONValue, approvalReason: String? = nil) {
        guard !acting else { return }
        acting = true
        let connection = store.connectionGeneration
        Task {
            defer { acting = false }
            if let approvalReason {
                guard await BiometricSecurityManager.shared.authenticateForApproval(reason: approvalReason) else { return }
            }
            guard !Task.isCancelled, store.connectionGeneration == connection else { return }
            do { _ = try await store.command(command, input: input); error = nil }
            catch { self.error = error.localizedDescription }
            await refresh()
        }
    }
    private func loadOlder() async {
        guard !loadingOlder, timeline.canLoadEarlier, let first = timeline.firstID else { return }
        let generation = store.connectionGeneration
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            let page = try await store.command("mobile:bot-messages", input: ["conversationId": .string(conversationID), "beforeId": .string(first), "limit": 100])
            guard !Task.isCancelled, store.connectionGeneration == generation else { return }
            if timeline.prepend(page.array, before: first) {
                updateCards()
                scrollCommand = .preserve(previousID: first, id: first)
            }
        } catch {
            if !Task.isCancelled, store.connectionGeneration == generation { self.error = error.localizedDescription }
        }
    }

    private var optionsMenu: some View {
        Menu {
            if let thread, let id = thread["id"].string {
                if thread["status"].string == "closed" {
                    Button("重新打开", systemImage: "arrow.uturn.backward") { act("mobile:bot-thread-review", ["threadId": .string(id), "action": "reopen"]) }
                } else {
                    Button("收尾这个任务", systemImage: "checkmark.circle") { act("mobile:bot-thread-review", ["threadId": .string(id), "action": "close"]) }
                }
                Button("取消关联", systemImage: "link.badge.plus", role: .destructive) {
                    act("mobile:bot-unlink-thread", ["threadId": .string(id)]); dismiss()
                }
            }
            if thread == nil && !isGroup && store.capabilities.contains("mobile:bot-update") {
                Divider()
                Button("编辑 Bot", systemImage: "pencil") { editingBot = true }
                Button("删除 Bot", systemImage: "trash", role: .destructive) { confirmDelete = true }
            }
            if thread == nil && isGroup && store.capabilities.contains("mobile:bot-conversation-rename") {
                Divider()
                Button("修改群名", systemImage: "pencil") { editingBot = true }
                Button("删除群聊", systemImage: "trash", role: .destructive) { confirmDelete = true }
            }
            if !conversation["linkedTargets"].array.isEmpty {
                Divider()
                ForEach(Array(conversation["linkedTargets"].array.enumerated()), id: \.offset) { _, target in
                    if store.capabilities.contains("mobile:session-chat"), let id = target["sessionId"].string {
                        Button("查看 Agent 聊天：\(store.session(id)?.name ?? "会话")") { agentSessionID = id }
                    }
                    Button("解除会话关联：\(store.session(target["sessionId"].string ?? "")?.name ?? "会话")", role: .destructive) {
                        Task { await unlink(target) }
                    }
                }
            }
        } label: { Image(systemName: "ellipsis.circle") }
            .accessibilityLabel("Bot 设置")
            .accessibilityIdentifier("remoteBot.more")
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 7) {
            if let error { ErrorText(text: error) }
            if let refreshError {
                BotSyncStatusRow(
                    hasCachedContent: !timeline.messages.isEmpty,
                    isSyncing: BotMonitor.shared.isSyncing,
                    lastSyncedAt: BotMonitor.shared.lastSyncedAt,
                    diagnostic: refreshDiagnosticError ?? refreshError,
                    retry: { Task { await refresh() } }
                )
            }
            if !activeExecutions.isEmpty { BotExecutionStrip(executions: activeExecutions, actions: cardActions, busy: acting) }
            if let replyTo {
                HStack(spacing: 6) {
                    Image(systemName: "arrowshape.turn.up.left.fill").font(.caption2)
                    Text("回复：\(snapshot["executions"].array.first { $0["id"].string == replyTo }?["goal"].string ?? "这个任务")").lineLimit(1)
                    Spacer(minLength: 4)
                    Button { self.replyTo = nil } label: { Image(systemName: "xmark.circle.fill") }.buttonStyle(.plain).accessibilityLabel("取消回复")
                }.font(.caption).foregroundStyle(palette.need).padding(.horizontal, 10).padding(.vertical, 6)
                    .background(palette.needBackground, in: Capsule())
            }
            if !threads.isEmpty {
                Button { showThreads = true } label: { TaskThreadChip(threads: threads) }
                    .buttonStyle(.plain).accessibilityIdentifier("remoteBot.threads")
            }
            if !conversation["linkedTargets"].array.isEmpty {
                Text("已接管 \(conversation["linkedTargets"].array.count) 个会话 · 下一条消息会交给 Mac 中的 Agent")
                    .font(.caption2).foregroundStyle(palette.secondary)
            }
            if !attachments.isEmpty || uploadingImage {
                ScrollView(.horizontal) {
                    HStack {
                        ForEach(Array(attachments.enumerated()), id: \.offset) { index, item in
                            if item["kind"].string == "image", let id = item["id"].string {
                                BotImageThumb(id: id, side: 54)
                                    .overlay(alignment: .topTrailing) {
                                        Button { attachments.remove(at: index) } label: {
                                            Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.6))
                                        }.buttonStyle(.plain).offset(x: 5, y: -5).accessibilityLabel("移除图片").accessibilityIdentifier("remoteBot.removeImage.\(index)")
                                    }.padding(.top, 5).padding(.trailing, 5)
                            } else {
                                Button("\(item["label"].string ?? "附件") ×") { attachments.remove(at: index) }
                                    .font(.caption).buttonStyle(.bordered)
                            }
                        }
                        if uploadingImage { ProgressView().controlSize(.small).frame(width: 54, height: 54) }
                    }
                }.scrollIndicators(.hidden)
            }
            ChatDraftEditor(draft: draft) { text in composerCard(text) }
        }
        .padding(.horizontal, 10)
        .padding(.top, 6)
        .padding(.bottom, 8)
        .background(palette.background.ignoresSafeArea(edges: .bottom))
    }

    private func composerCard(_ text: Binding<String>) -> some View {
        let card = RoundedRectangle(cornerRadius: 22, style: .continuous)
        let voiceBackground = palette.dark ? palette.fill : palette.card
        let releaseTitle = VoiceSettings.shared.preferences.afterRelease.title(terminal: false)

        return VStack(alignment: .leading, spacing: 8) {
            if talkBar {
                VStack(spacing: 6) {
                    if !draft.text.isEmpty {
                        VoiceDraftPreview(text: draft.text, foreground: palette.ink, secondary: palette.secondary, background: voiceBackground) {
                            talkBar = false
                        }
                    }
                    HoldToTalkButton(background: voiceBackground, foreground: palette.ink, height: 38,
                                     title: draft.text.isEmpty ? "按住 说话" : "按住 接着说", canEdit: true,
                                     releaseTitle: releaseTitle, context: { voiceContext }, finished: voiceFinished)
                }
            } else {
                let prompt = thread.map { "发给任务「\($0["title"].string ?? "")」" } ?? "给 \(botName) 发消息"
                TextField(prompt, text: text, prompt: Text(prompt).foregroundStyle(palette.secondary), axis: .vertical)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1...8)
                    .focused($draftFocused)
                    .padding(.vertical, 2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("remoteBot.draft")
            }

            HStack(spacing: 8) {
                addMenu
                Spacer(minLength: 6)
                modelButton
                ComposerVoiceModeButton(talk: $talkBar, tint: palette.ink, size: 34)
                if draft.hasContent || sending {
                    Button { Task { await send() } } label: {
                        Group {
                            if sending {
                                ProgressView().tint(palette.onAccent)
                            } else {
                                Image(systemName: "arrow.up").font(.system(.subheadline, weight: .bold))
                            }
                        }
                        .frame(width: 34, height: 34)
                        .background(palette.accent, in: Circle())
                        .foregroundStyle(palette.onAccent)
                    }
                    .buttonStyle(.plain)
                    .disabled(sending)
                    .accessibilityLabel("发送")
                    .accessibilityIdentifier("remoteBot.send")
                } else {
                    HoldToTalkCircleButton(background: palette.claude, foreground: .white, size: 34, canEdit: true,
                                           releaseTitle: releaseTitle, context: { voiceContext }, finished: voiceFinished)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 10)
        .padding(.bottom, 8)
        .background(palette.dark ? palette.card : palette.fill, in: card)
        .overlay {
            card.strokeBorder(palette.dark ? palette.line : palette.line.opacity(0.6), lineWidth: 0.5)
                .allowsHitTesting(false)
        }
    }

    private var addMenu: some View {
        Menu {
            Button("接管会话", systemImage: "terminal") { picker = .session }
            if thread == nil {
                Button("关联任务", systemImage: "checklist") { picker = .task }
                Button("关联整列", systemImage: "rectangle.split.2x1") { picker = .stage }
            }
            Button("选择主机", systemImage: "server.rack") { picker = .host }
            Divider()
            if canAttachImages { Button("添加图片", systemImage: "photo") { showImages = true } }
            Button("添加文本文件", systemImage: "paperclip") { importingFile = true }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 19, weight: .regular))
                .frame(width: 34, height: 34)
                .contentShape(Rectangle())
        }.foregroundStyle(palette.ink).accessibilityLabel("添加").accessibilityIdentifier("remoteBot.add")
    }

    /// What the user is likely to say: names on screen, code words from recent messages, the Bot's last line.
    private var voiceContext: VoiceContext {
        let recent = timeline.messages.suffix(8)
        let lastBot = recent.last { $0["sender"].string != "me" }?["text"].string
        var names = [botName]
        if let name = conversation["name"].string, name != botName { names.append(name) }
        names += conversation["linkedTargets"].array.compactMap { store.session($0["sessionId"].string ?? "")?.name }
        return VoiceContext(names: names, recentText: recent.compactMap { $0["text"].string }.joined(separator: "\n"), agentLine: lastBot)
    }
    /// The words join the draft; the bar stays on "按住 说话" for the next stretch.
    private func voiceFinished(_ text: String, _ zone: VoiceZone) {
        draft.text = SegmentedTranscript.join(draft.text, text)
        if zone == .send && VoiceSettings.shared.preferences.afterRelease == .send {
            Task { await send(); if let error { Logger(subsystem: "com.misterraindrop.moshi", category: "voice").error("voice send failed: \(error, privacy: .public)") } }
        }
    }

    private var modelButton: some View {
        Menu {
            Section("模型") {
                Button("Mac 默认模型") { Task { await setOptions(["brainProvider": "codex", "brainModel": ""]) } }
                ForEach(Array(modelOptions.enumerated()), id: \.offset) { _, option in
                    if let id = option["id"].string, let label = option["label"].string {
                        Button(label) {
                            var patch: [String: JSONValue] = ["brainProvider": option["provider"], "brainModel": .string(id)]
                            if reasoningEffort != "auto",
                               case .array(let raw) = option["supportedEfforts"],
                               !raw.compactMap(\.string).contains(reasoningEffort) {
                                patch["reasoningEffort"] = "auto"
                            }
                            Task { await setOptions(patch) }
                        }
                    }
                }
            }
            if supportedEfforts.count > 1 || reasoningEffort != "auto" {
                Section("思考深度") {
                    ForEach(supportedEfforts, id: \.self) { effort in
                        Button(RemoteBotConversationView.effortNames[effort] ?? effort) { Task { await setOptions(["reasoningEffort": .string(effort)]) } }
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text(RemoteBotConversationView.shortModelName(modelName))
                    .font(.system(.footnote, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                if reasoningEffort != "auto" && !effortName.isEmpty {
                    Text(effortName)
                        .font(.system(.footnote, weight: .regular))
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
            }
            .frame(minHeight: 34)
            .padding(.horizontal, 4)
            .contentShape(Rectangle())
        }.accessibilityLabel("模型 \(modelName)，思考深度 \(effortName)").accessibilityIdentifier("remoteBot.model")
    }

    /// Shrinks the photo, stores it on the Mac and adds it to the next message.
    private func attachImage(_ load: @escaping @MainActor () async throws -> URL) {
        guard !uploadingImage else { return }
        guard attachments.filter({ $0["kind"].string == "image" }).count < 6 else { error = "一条消息最多带 6 张图片"; return }
        uploadingImage = true; error = nil
        Task { @MainActor in
            defer { uploadingImage = false }
            do {
                let file = try await load()
                defer { try? FileManager.default.removeItem(at: file) }
                let generation = store.connectionGeneration
                let (data, encoded) = try await Task.detached {
                    let data = try RecentPhotos.botImageData(file)
                    return (data, data.base64EncodedString())
                }.value
                guard !Task.isCancelled, generation == store.connectionGeneration else { return }
                let saved = try await store.command("mobile:bot-image-save", input: ["data": .string(encoded)])
                guard !Task.isCancelled, generation == store.connectionGeneration else { return }
                guard let id = saved["id"].string else { throw MacError.invalidResponse }
                BotImageCache.shared.store(data, for: .init(connection: generation, id: id))
                let count = attachments.filter { $0["kind"].string == "image" }.count
                attachments.append(["kind": "image", "id": .string(id), "label": .string("图片 \(count + 1)")])
                draftFocused = true
            } catch { self.error = "图片没有添加：" + error.localizedDescription }
        }
    }

    private func resourcePicker(_ kind: BotResourceKind) -> some View {
        List {
            switch kind {
            case .session:
                ForEach(store.snapshot.sessions.filter { $0.kind == .tmux }) { session in
                    Button("\(store.host(session.hostID)?.name ?? "Mac") · \(session.name)") {
                        Task {
                            do {
                                _ = try await store.command("mobile:bot-link-session", input: ["conversationId": .string(conversationID), "hostId": .string(session.hostID), "sessionId": .string(session.id)])
                                picker = nil; await refresh()
                            } catch { self.error = error.localizedDescription; picker = nil }
                        }
                    }
                }
            case .task:
                ForEach(store.snapshot.tasks) { task in Button(task.title) { attach(kind: "task", id: task.id, label: task.title) } }
            case .stage:
                ForEach(store.snapshot.stages) { stage in Button(stage.title) { attach(kind: "stage", id: stage.id, label: stage.title) } }
            case .host:
                ForEach(store.snapshot.hosts) { host in Button(host.name) { attach(kind: "host", id: host.id, label: host.name) } }
            }
        }
        .navigationTitle(kind.title).navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { picker = nil } } }
    }

    private func attach(kind: String, id: String, label: String) {
        if !attachments.contains(where: { $0["kind"].string == kind && $0["id"].string == id }) {
            attachments.append(["kind": .string(kind), "id": .string(id), "label": .string(label)])
        }
        picker = nil
    }

    private func refresh(pollSnapshot: Bool = true) async {
        guard !Task.isCancelled, store.capabilities.contains("mobile:bot-snapshot") else { return }
        let generation = store.connectionGeneration
        // The application monitor owns snapshot polls and event invalidation.
        // Only mutations and explicit retries require an extra snapshot.
        if pollSnapshot { await BotMonitor.shared.poll(store) }
        guard !Task.isCancelled, store.connectionGeneration == generation else { return }
        await refreshQueue.run {
            guard store.connectionGeneration == generation else { return }
            await fetchMessages(generation: generation)
        }
    }

    private func fetchMessages(generation: UUID) async {
        do {
            let page = try await store.command("mobile:bot-messages", input: ["conversationId": .string(conversationID)])
            guard !Task.isCancelled, store.connectionGeneration == generation else { return }
            let previousTail = timeline.messages.last?.botMessageID
            if timeline.update(page.array) {
                _ = scroll.tailChanged(from: previousTail, to: timeline.messages.last?.botMessageID)
                updateCards()
            }
            refreshError = nil
            refreshDiagnosticError = nil
            // Opening a task that waits for you takes it off the unread count, as on the Mac.
            if scroll.following, let thread, thread["status"].string == "waiting", thread["unread"].bool {
                _ = try? await store.command("mobile:bot-thread-review", input: ["threadId": .string(conversationID), "action": "read"])
            }
        } catch {
            if !Task.isCancelled, store.connectionGeneration == generation {
                refreshError = error.localizedDescription
                refreshDiagnosticError = (error as? MacTransportError)?.diagnosticDescription ?? error.localizedDescription
            }
        }
    }

    private func setOptions(_ change: [String: JSONValue]) async {
        var input = change; input["conversationId"] = .string(conversationID)
        do { _ = try await store.command("mobile:bot-options", input: .object(input)); error = nil; await refresh() }
        catch { self.error = error.localizedDescription }
    }

    private func unlink(_ target: JSONValue) async {
        do {
            _ = try await store.command("mobile:bot-unlink-session", input: ["conversationId": .string(conversationID),
                "hostId": .string(target["hostId"].string ?? ""), "sessionId": .string(target["sessionId"].string ?? "")])
            error = nil
            await refresh()
        } catch { self.error = error.localizedDescription }
    }

    private func send(text fixed: String? = nil, replyTo fixedReply: String? = nil) async {
        guard !sending else { return }
        sending = true; error = nil
        let submittedDraft = fixed ?? draft.text
        let text = submittedDraft.trimmingCharacters(in: .whitespacesAndNewlines), refs = fixed == nil ? attachments : []
        let reply = fixedReply ?? (fixed == nil ? replyTo : nil)
        // Keep the idempotency key across a timeout or app restart. Only the
        // digest and key are saved locally; the message and attachments stay on Mac.
        let payload: JSONValue = ["text": .string(text), "attachments": .array(refs), "replyTo": reply.map { .string($0) } ?? .null]
        let encoder = JSONEncoder(); encoder.outputFormatting = .sortedKeys
        guard let payloadData = try? encoder.encode(payload) else {
            error = "无法准备消息，请重试。"; sending = false; return
        }
        let digest = SHA256.hash(data: payloadData).map { String(format: "%02x", $0) }.joined()
        let pendingKey = "remoteBot.pendingSend.\(conversationID)"
        let previous = UserDefaults.standard.dictionary(forKey: pendingKey) as? [String: String]
        let messageID = previous?["digest"] == digest ? (previous?["id"] ?? UUID().uuidString) : UUID().uuidString
        UserDefaults.standard.set(["digest": digest, "id": messageID], forKey: pendingKey)
        do {
            var input: [String: JSONValue] = ["conversationId": .string(conversationID),
                "clientMessageId": .string(messageID), "text": .string(text), "attachments": .array(refs)]
            if let reply { input["replyToExecutionId"] = .string(reply) }
            _ = try await store.command("mobile:bot-send", input: .object(input))
            UserDefaults.standard.removeObject(forKey: pendingKey)
            // Keep anything the user typed or attached while this request was in flight.
            if fixed == nil {
                if draft.text == submittedDraft { draft.text = "" }
                if attachments == refs { attachments = [] }
                if replyTo == reply { replyTo = nil }
                persistComposerState()
            }
            await refresh()
        } catch { self.error = "发送结果未确认，请先刷新 Mac 对话，再决定是否重试。\n\(error.localizedDescription)" }
        sending = false
    }

    private var draftPairingKey: String {
        store.macClient?.pairingCacheKey ?? "local"
    }

    private func restoreSavedComposerState() {
        let saved = RemoteBotDraftStore.shared.load(pairingKey: draftPairingKey, conversationID: conversationID)
        if draft.text.isEmpty && !saved.text.isEmpty { draft.text = saved.text }
        if attachments.isEmpty && !saved.attachments.isEmpty { attachments = saved.attachments }
        if replyTo == nil, let savedReply = saved.replyTo { replyTo = savedReply }
    }

    private func persistComposerState() {
        RemoteBotDraftStore.shared.save(
            .init(text: draft.text, attachments: attachments, replyTo: replyTo),
            pairingKey: draftPairingKey,
            conversationID: conversationID
        )
    }
}

private enum BotResourceKind: String, Identifiable {
    case session, task, stage, host
    var id: String { rawValue }
    var title: String { switch self { case .session: "接管会话"; case .task: "关联任务"; case .stage: "关联整列"; case .host: "选择主机" } }
}

/// Picks board tasks to give threads of their own, as the Mac does: several
/// single tasks, or every open task of one column. Each starts right away.
private struct TaskLinkPicker: View {
    let columns: Bool
    let tasks: [WorkTask]
    let stages: [BoardStage]
    let linked: Set<String>
    /// How many threads the conversation may still get.
    let max: Int
    let link: ([String]) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.moshiPalette) private var palette
    @State private var picked: Set<String> = []
    @State private var working = false
    @State private var error: String?
    private var open: [WorkTask] { tasks.filter { $0.completed != true } }

    var body: some View {
        List {
            Section {
                if columns {
                    ForEach(stages) { stage in
                        let fresh = open.filter { $0.stageID == stage.id && !linked.contains($0.id) }
                        Button { run(fresh.map(\.id)) } label: {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(stage.title).foregroundStyle(palette.ink)
                                Text(fresh.isEmpty ? "没有要关联的新任务" : fresh.count > max ? "\(fresh.count) 个任务，超过还能关联的 \(max) 个，请改为逐个选择" : "关联 \(fresh.count) 个任务")
                                    .font(.caption).foregroundStyle(palette.secondary)
                            }
                        }.disabled(working || fresh.isEmpty || fresh.count > max)
                            .accessibilityIdentifier("taskLink.stage.\(stage.id)")
                    }
                } else {
                    ForEach(open) { task in
                        let isLinked = linked.contains(task.id), isPicked = picked.contains(task.id)
                        Button { toggle(task.id) } label: {
                            HStack(spacing: 12) {
                                Image(systemName: isLinked || isPicked ? "checkmark.circle.fill" : "circle")
                                    .font(.title3).foregroundStyle(isLinked ? palette.faint : isPicked ? palette.accent : palette.secondary)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(task.title).foregroundStyle(isLinked ? palette.secondary : palette.ink)
                                    Text(stages.first { $0.id == task.stageID }?.title ?? "未分组").font(.caption).foregroundStyle(palette.secondary)
                                }
                                Spacer()
                                if isLinked { Text("已关联").font(.caption).foregroundStyle(palette.faint) }
                            }
                        }.disabled(isLinked || (!isPicked && picked.count >= max))
                            .accessibilityIdentifier("taskLink.task.\(task.id)")
                    }
                }
            } header: {
                Text("每个任务在自己的对话里进行，关联后马上开始")
            } footer: {
                if !columns { Text(max <= 0 ? "这个对话关联的任务已满，先收尾或移除一些。" : "还能关联 \(max) 个") }
            }
            if (columns ? stages.isEmpty : open.isEmpty) {
                Text(columns ? "看板上还没有列。" : "看板上没有未完成的任务。").foregroundStyle(palette.secondary)
            }
            if let error { ErrorText(text: error) }
        }
        .navigationTitle(columns ? "选择整列" : "选择任务（可多选）").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            if !columns {
                ToolbarItem(placement: .confirmationAction) {
                    Button(picked.isEmpty ? "关联" : "关联 \(picked.count) 个") { run(Array(picked)) }
                        .disabled(working || picked.isEmpty).accessibilityIdentifier("taskLink.confirm")
                }
            }
        }
    }

    private func toggle(_ id: String) {
        if picked.contains(id) { picked.remove(id) } else if picked.count < max { picked.insert(id) }
    }
    private func run(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        // Keep the board's order, as the Mac links them.
        let ordered = open.map(\.id).filter { ids.contains($0) }
        Task {
            working = true; defer { working = false }
            do { try await link(ordered); dismiss() } catch { self.error = error.localizedDescription }
        }
    }
}

/// The bar above the composer: how many tasks are linked and how many wait for you.
private struct TaskThreadChip: View {
    let threads: [JSONValue]
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        let waiting = threads.filter { $0["status"].string == "waiting" }.count
        let running = threads.filter { $0["status"].string == "running" }.count
        HStack(spacing: 6) {
            Image(systemName: "checklist").font(.caption)
            Text("关联任务 \(threads.count)").font(.caption.weight(.semibold))
            if waiting > 0 { Text("· \(waiting) 个等你决定").font(.caption).foregroundStyle(palette.need) }
            if running > 0 { Text("· \(running) 个运行中").font(.caption).foregroundStyle(palette.run) }
            Image(systemName: "chevron.up").font(.system(size: 9, weight: .semibold))
        }
        .foregroundStyle(palette.ink).padding(.horizontal, 10).padding(.vertical, 6)
        .background(palette.fill, in: Capsule())
    }
}

/// A conversation's linked tasks: open one, or finish, defer or remove it.
private struct TaskThreadList: View {
    let threads: [JSONValue]
    let open: (String) -> Void
    let review: (String, String) -> Void
    let unlink: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.moshiPalette) private var palette
    static let labels = ["waiting": "等你决定", "running": "运行中", "idle": "空闲", "closed": "已收尾"]

    var body: some View {
        List {
            ForEach(threads.compactMap { thread in thread["id"].string.map { ($0, thread) } }, id: \.0) { id, thread in
                let status = thread["status"].string ?? "idle"
                Button { open(id) } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            if thread["unread"].bool { Circle().fill(palette.needDot).frame(width: 7, height: 7) }
                            Text(thread["title"].string ?? "任务").font(.body.weight(.semibold)).foregroundStyle(palette.ink).lineLimit(1)
                            Spacer(minLength: 6)
                            if status == "running" { ProgressView().controlSize(.mini) }
                            Text(Self.labels[status] ?? status).font(.caption.weight(.semibold))
                                .foregroundStyle(status == "waiting" ? palette.need : status == "running" ? palette.run : palette.faint)
                        }
                        if let text = thread["preview"]["text"].string, !text.isEmpty {
                            Text(text.replacingOccurrences(of: "\n", with: " ")).font(.subheadline).foregroundStyle(palette.secondary).lineLimit(2)
                        }
                    }
                }
                .accessibilityIdentifier("taskThread.\(id)")
                .swipeActions(edge: .trailing) {
                    Button("取消关联", role: .destructive) { unlink(id) }
                    if status == "closed" { Button("重新打开") { review(id, "reopen") }.tint(.blue) }
                    else if status != "running" { Button("收尾") { review(id, "close") }.tint(.green) }
                }
                .swipeActions(edge: .leading) {
                    if status == "waiting" { Button("稍后") { review(id, "skip") }.tint(.orange) }
                }
            }
        }
        .navigationTitle("关联任务").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
        .overlay { if threads.isEmpty { Text("还没有关联任务").foregroundStyle(palette.secondary) } }
    }
}

/// Edits a Bot's name and duty, or a group's name, on the Mac. Other settings are kept as they are.
private struct BotEditView: View {
    let bot: JSONValue
    let conversation: JSONValue
    let isGroup: Bool
    var saved: () async -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var responsibility = ""
    @State private var working = false
    @State private var error: String?
    var body: some View {
        Form {
            Section(isGroup ? "群名" : "Bot") {
                TextField("名称", text: $name).accessibilityIdentifier("botEdit.name")
                if !isGroup { TextField("职责", text: $responsibility, axis: .vertical).lineLimit(2...5) }
            }
            if let error { ErrorText(text: error) }
        }
        .navigationTitle(isGroup ? "修改群名" : "编辑 Bot").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(working) }
            ToolbarItem(placement: .confirmationAction) {
                Button("保存") { Task { await save() } }.disabled(working || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .onAppear {
            name = isGroup ? conversation["name"].string ?? "" : bot["name"].string ?? ""
            responsibility = bot["responsibility"].string ?? ""
        }
    }
    private func save() async {
        working = true; defer { working = false }
        do {
            if isGroup {
                _ = try await store.command("mobile:bot-conversation-rename", input: ["id": .string(conversation["id"].string ?? ""), "name": .string(name)])
            } else {
                var draft: [String: JSONValue] = [:]
                for key in ["avatar", "avatarKind", "avatarColor", "environment", "runHostId", "hostIds", "defaultAgent", "model", "reasoningEffort"] where bot[key] != .null { draft[key] = bot[key] }
                draft["name"] = .string(name.trimmingCharacters(in: .whitespacesAndNewlines))
                draft["responsibility"] = .string(responsibility)
                if draft["environment"] == nil { draft["environment"] = "Mac" }
                _ = try await store.command("mobile:bot-update", input: ["id": .string(bot["id"].string ?? ""), "draft": .object(draft)])
            }
            await saved(); dismiss()
        } catch { self.error = error.localizedDescription }
    }
}

/// Calm inline sync notice when Bot polling fails: keeps cached conversations visible,
/// provides a retry button, and tucks raw transport errors under expandable diagnostics.
private struct BotSyncStatusRow: View {
    let hasCachedContent: Bool
    let isSyncing: Bool
    let lastSyncedAt: Date?
    let diagnostic: String
    let retry: () -> Void
    @Environment(\.moshiPalette) private var palette
    @State private var showDetails = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "wifi.exclamationmark")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(palette.need)
                VStack(alignment: .leading, spacing: 2) {
                    Text(hasCachedContent ? "同步暂时中断，正在显示上次缓存的内容" : "暂时无法连接到 Mac 同步 Bot")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(palette.ink)
                    if let lastSyncedAt {
                        Text("上次更新于 \(lastSyncedAt.formatted(date: .omitted, time: .shortened))")
                            .font(.caption2)
                            .foregroundStyle(palette.secondary)
                    }
                }
                Spacer(minLength: 8)
                if isSyncing {
                    ProgressView().controlSize(.small)
                } else {
                    Button("重试", action: retry)
                        .font(.footnote.weight(.semibold))
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                }
            }

            if !diagnostic.isEmpty {
                Button {
                    withAnimation(.snappy) { showDetails.toggle() }
                } label: {
                    HStack(spacing: 4) {
                        Text(showDetails ? "收起诊断信息" : "查看诊断信息")
                        Image(systemName: showDetails ? "chevron.up" : "chevron.down")
                            .font(.caption2)
                    }
                    .font(.caption2)
                    .foregroundStyle(palette.secondary)
                }
                .buttonStyle(.plain)

                if showDetails {
                    Text(diagnostic)
                        .font(.caption2.monospaced())
                        .foregroundStyle(palette.secondary)
                        .textSelection(.enabled)
                }
            }
        }
        .padding(12)
        .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .listRowSeparator(.hidden)
    }
}
