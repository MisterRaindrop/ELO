import SwiftUI
import MoshiCore

/// Displays pending items shared from other iOS apps via `MoshiShareInboxStore`
/// and lets the user route them into a running session or Daily Chat.
struct IncomingShareSheet: View {
    let coordinator: NavigationCoordinator
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var payloads: [MoshiSharedPayload] = []
    @State private var statusMessage: String?

    @State private var importing = false
    @State private var confirmDiscard = false
    private let inbox = MoshiShareInboxStore()

    var body: some View {
        NavigationStack {
            List {
                if let statusMessage {
                    Section {
                        Text(statusMessage).font(.footnote).foregroundStyle(palette.ink)
                            .listRowBackground(palette.card)
                    }
                }
                if payloads.isEmpty {
                    ContentUnavailableView(
                        "没有待处理的分享内容",
                        systemImage: "square.and.arrow.down",
                        description: Text("从 Safari、相册或其他应用通过系统「共享 → Moshi」发来的内容会出现在这里。")
                    )
                    .listRowBackground(palette.background)
                } else {
                    ForEach(payloads) { item in
                        Section {
                            VStack(alignment: .leading, spacing: 8) {
                                if let text = item.text, !text.isEmpty {
                                    Text(text).font(.subheadline).foregroundStyle(palette.ink).lineLimit(6)
                                }
                                if let url = item.url {
                                    Label(url.absoluteString, systemImage: "link")
                                        .font(.caption)
                                        .foregroundStyle(palette.secondary)
                                        .lineLimit(2)
                                }
                                if !item.filePaths.isEmpty {
                                    Label("\(item.filePaths.count) 个附件文件", systemImage: "paperclip")
                                        .font(.caption)
                                        .foregroundStyle(palette.secondary)
                                }
                                HStack(spacing: 8) {
                                    if !item.formattedText.isEmpty {
                                        Button("复制文字") {
                                            UIPasteboard.general.string = item.formattedText
                                            statusMessage = "已复制，分享仍保留在收件箱。"
                                        }
                                        .buttonStyle(SecondaryCapsuleStyle())
                                    }
                                    Button("导入 Chat 草稿") { beginImport(item) }
                                        .buttonStyle(PrimaryCapsuleStyle())
                                        .disabled(store.macClient == nil)
                                }
                                if store.capabilities.contains("mobile:session-upload-directory") {
                                    Menu("上传附件并加入工作会话草稿") {
                                        ForEach(store.snapshot.sessions.filter {
                                            $0.kind == .tmux && store.supports(command: "mobile:session-upload-directory", forSessionID: $0.id)
                                        }) { session in
                                            Button("\(store.host(session.hostID)?.name ?? session.hostID) · \(session.name)") {
                                                beginImport(item, session: session)
                                            }
                                        }
                                    }
                                    .buttonStyle(.borderless)
                                }
                                if store.macClient == nil && !store.isFederated {
                                    Text("请先连接目标 Mac。分享会保留在本机。").font(.footnote)
                                }
                            }
                            .padding(.vertical, 4)
                            .listRowBackground(palette.card)
                        } header: {
                            ListHeader(title: item.sourceApp ?? "系统分享", detail: item.createdAt.formatted(date: .omitted, time: .shortened))
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .navigationTitle("收到的分享")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } }
                if !payloads.isEmpty {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("清空", role: .destructive) { confirmDiscard = true }
                    }
                }
            }
            .disabled(importing)
            .interactiveDismissDisabled(importing)
            .overlay { if importing { ProgressView("正在导入…").padding().background(.regularMaterial, in: .rect(cornerRadius: 12)) } }
            .confirmationDialog("删除收件箱中的分享和附件？", isPresented: $confirmDiscard) {
                Button("删除全部", role: .destructive) {
                    let items = payloads
                    importing = true
                    Task {
                        defer { importing = false }
                        let failures = await Task.detached { [inbox] in inbox.discard(items) }.value
                        statusMessage = failures == 0 ? nil : "\(failures) 条分享已变化或无法删除，请核对后重试。"
                        await reload()
                    }
                }
            }
            .task { await reload() }
        }
    }

    private func reload() async {
        payloads = await Task.detached { [inbox] in inbox.pending() }.value
    }

    private func beginImport(_ item: MoshiSharedPayload, session: TerminalSession? = nil) {
        guard !importing else { return }
        if let session {
            guard store.client(forSessionID: session.id) != nil else { return }
        } else if store.macClient == nil { return }
        let generation = store.connectionGeneration
        let daily = store.dailyScope(nil)
        importing = true
        statusMessage = nil
        Task {
            defer { importing = false }
            do {
                let target: ConversationScope
                let content: SharedChatContent
                if let session {
                    guard let base = store.conversationScope(session.id), base.hostID == session.hostID,
                          generation == store.connectionGeneration else { throw MacError.disconnected }
                    target = try await store.verifiedAgentScope(for: base, generation: generation)
                    let files = try await Task.detached { [inbox] in try inbox.validatedFiles(for: item) }.value
                    var parts = [item.formattedText]
                    for file in files {
                        let path = try await store.uploadToSessionHost(file, scope: target) {
                            store.connectionGeneration == generation
                        }
                        parts.append(path)
                    }
                    guard try await store.verifiedAgentScope(for: base, generation: generation) == target else {
                        throw MacError.server("目标会话已变化，原分享仍保留在收件箱。")
                    }
                    content = SharedChatContent(text: parts.filter { !$0.isEmpty }.joined(separator: "\n"), images: [])
                } else {
                    target = daily
                    content = try await SharedChatContent.read(item, from: inbox)
                }
                guard generation == store.connectionGeneration, daily == store.dailyScope(nil) else { throw MacError.disconnected }
                if session != nil {
                    try await SessionScratch.importChat(id: item.id, text: content.text, scope: target)
                } else {
                    try await DraftPersistenceHelper.shared.importShare(id: item.id, text: content.text, images: content.images, for: .scoped(.daily, daily))
                }
                guard generation == store.connectionGeneration,
                      session == nil || store.conversationScope(target.sessionID) == target.session else { throw MacError.disconnected }
                try await Task.detached { [inbox] in try inbox.finishImport(item) }.value
                guard generation == store.connectionGeneration else { await reload(); return }
                if let session {
                    guard store.conversationScope(session.id) == target.session else { await reload(); return }
                    coordinator.openTerminal(session.id, openChat: true)
                } else {
                    coordinator.shareImportGeneration &+= 1
                    if coordinator.compact { coordinator.openDailyChat(nil) }
                    else { coordinator.chatPath = []; coordinator.push(.dailyChat(chatID: nil)) }
                }
                dismiss()
            } catch {
                statusMessage = "导入未完成，已保留分享。\(error.localizedDescription)"
                await reload()
            }
        }
    }
}

@MainActor extension WorkspaceStore {
    /// Resolve the live Agent before appending an external draft. A cached
    /// session row alone cannot identify the Agent currently in that pane.
    func verifiedAgentScope(for scope: ConversationScope, generation: UUID) async throws -> ConversationScope {
        guard connectionGeneration == generation, conversationScope(scope.sessionID) == scope else { throw MacError.disconnected }
        let result = try await command("mobile:session-chat", input: [
            "hostId": .string(scope.hostID), "sessionId": .string(scope.sessionID), "cursor": ""
        ])
        try Task.checkCancellation()
        guard connectionGeneration == generation, conversationScope(scope.sessionID) == scope else { throw MacError.disconnected }
        guard result["available"].bool, let identity = result["identity"].string, !identity.isEmpty else {
            throw MacError.server("无法确认目标 Agent，请打开工作会话后重试。")
        }
        return ConversationScope(pairingKey: scope.pairingKey, hostID: scope.hostID, sessionID: scope.sessionID,
                                 transcriptIdentity: identity, agentSessionID: result["agentSessionID"].string)
    }
}

private extension MoshiSharedPayload {
    var formattedText: String {
        [text, url?.absoluteString].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
    }
}

struct SharedChatContent: Sendable {
    let text: String
    let images: [DailyChatImage]

    @concurrent static func read(_ item: MoshiSharedPayload, from inbox: MoshiShareInboxStore) async throws -> Self {
        var parts = [item.formattedText]
        var images = [DailyChatImage]()
        for file in try inbox.validatedFiles(for: item) {
            try Task.checkCancellation()
            let data = try Data(contentsOf: file, options: .mappedIfSafe)
            let name = file.lastPathComponent
            if let jpeg = MinimalChatPhotoCompressor.jpegBase64(from: data) {
                images.append(DailyChatImage(name: name, mimeType: "image/jpeg", data: jpeg))
            } else if data.count <= 64_000, let text = String(data: data, encoding: .utf8), !text.contains("\0") {
                parts.append("[\(name)]\n```\n\(text)\n```")
            } else {
                throw MacError.server("Chat 支持图片和 64 KB 以内的 UTF-8 文件。请将 \(name) 上传到工作会话。")
            }
        }
        return Self(text: parts.filter { !$0.isEmpty }.joined(separator: "\n\n"), images: images)
    }
}

/// Hardware-keyboard / iPad `⌘K` quick command & session switcher palette.
struct MoshiCommandPaletteSheet: View {
    let coordinator: NavigationCoordinator
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @FocusState private var searchFocused: Bool

    var body: some View {
        let topology = store.topology
        let sessions = topology.resolvedSessions(hostIDs: nil, query: query.trimmingCharacters(in: .whitespacesAndNewlines))
        NavigationStack {
            List {
                if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Section("快捷跳转") {
                        paletteAction("待处理看板", symbol: "square.grid.2x2") {
                            dismiss()
                            coordinator.openPendingBoard()
                        }
                        paletteAction("新建会话", symbol: "plus.circle") {
                            dismiss()
                            coordinator.openCreateWorkspace(.session)
                        }
                        paletteAction("Daily Chat", symbol: "bubble.left") {
                            dismiss()
                            coordinator.selectTab(.chat)
                        }
                        paletteAction("用量与账号", symbol: "gauge.medium") {
                            dismiss()
                            coordinator.systemPath = [.usage]
                            coordinator.selectTab(.system)
                        }
                    }
                }

                Section("会话 (\(sessions.count))") {
                    ForEach(sessions.prefix(15)) { item in
                        Button {
                            dismiss()
                            coordinator.openSession(item, topology: topology)
                        } label: {
                            SessionListRow(item: item, subtitle: item.detailLine(includeHost: true))
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(palette.background)
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .navigationTitle("快速命令")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: "搜索会话、主机或命令…")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
        }
    }

    private func paletteAction(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                RowGlyph(symbol: symbol)
                Text(title).font(.body).foregroundStyle(palette.ink)
            }
        }
        .buttonStyle(.plain)
        .listRowBackground(palette.background)
    }
}
