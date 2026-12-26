import SwiftUI
import MoshiCore

struct CacheRecoveryView: View {
    @Environment(\.moshiPalette) private var palette
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var confirmingRepair = false
    @State private var saving = false
    @State private var error: String?
    @State private var result: String?

    private let drafts = DraftPersistenceHelper.shared
    private let uploads = AttachmentUploadQueue.shared
    private var hasLocalIssue: Bool { drafts.saveError != nil || uploads.storageError != nil }
    private var busy: Bool { saving || store.isRepairingCache }

    var body: some View {
        let needsSave = store.persistenceError != nil || hasLocalIssue
        List { Group {
            Section {
                HStack(spacing: 12) {
                    RowGlyph(symbol: store.cacheNeedsRepair || needsSave ? "exclamationmark.triangle" : "checkmark.circle")
                    VStack(alignment: .leading, spacing: 2) {
                        // Its own element, not merged with the description: UI tests read this text.
                        rowTitle(store.cacheNeedsRepair ? "手机缓存需要修复" : needsSave ? "修改尚未保存" : "手机存储正常")
                            .accessibilityIdentifier("cache.status")
                        Text("\(store.macName) 的主机和任务保存在 Mac；这台 iPhone 保存显示缓存、聚焦、草稿和助手选项。")
                            .font(EloTypography.settingsSubtitle).foregroundStyle(palette.secondary)
                            .lineSpacing(1.5).fixedSize(horizontal: false, vertical: true)
                    }
                }.padding(.vertical, 2)
                if let issue = store.persistenceError { issueRow(issue) }
                if let issue = drafts.saveError { issueRow(issue) }
                if let issue = uploads.storageError { issueRow(issue) }
            }
            if store.cacheNeedsRepair {
                Section {
                    Button {
                        error = nil
                        result = nil
                        confirmingRepair = true
                    } label: {
                        HStack(spacing: 12) {
                            actionTitle(store.isRepairingCache ? "正在同步与修复…" : "修复手机缓存")
                            Spacer(minLength: 8)
                            if store.isRepairingCache { ProgressView().controlSize(.small).tint(palette.secondary) }
                        }
                    }.disabled(!store.canRepairCache || busy).accessibilityIdentifier("cache.repair")
                } footer: {
                    VStack(alignment: .leading, spacing: 4) {
                        if MobileDataSaver.shared.isOffline {
                            EloSettingsSectionFooter("当前离线。连接 Mac 后可修复缓存，已有备份仍可导出。")
                        }
                        EloSettingsSectionFooter("先读取 Mac 最新数据，再备份原缓存并重建。当前页面里仍可用的手机设置与草稿会保留；原文件中无法读取的内容不会自动恢复。若曾提交任务但没收到结果，请先在 Mac 核对，避免重复创建。")
                    }
                }
            }
            if hasLocalIssue || (!store.cacheNeedsRepair && store.persistenceError != nil) {
                Section {
                    Button { Task { await retrySaving() } } label: { actionTitle(saving ? "正在保存…" : "重试保存") }
                        .disabled(busy).accessibilityIdentifier("cache.retrySave")
                }
            }
            let pending = uploads.items.filter { $0.status != .uploaded }.count
            if pending > 0 {
                Section {
                    NavigationLink { PendingAttachmentManager() } label: {
                        HStack(spacing: 12) {
                            RowGlyph(symbol: "arrow.up.doc")
                            rowTitle("待上传附件 \(pending) 个")
                        }
                    }.accessibilityElement(children: .combine).accessibilityIdentifier("cache.pendingUploads")
                } footer: {
                    EloSettingsSectionFooter("可查看原归属、删除本地文件或核对后认领。上传结果未确认时，请先在 Mac 核对。")
                }
            }
            if let result, !needsSave {
                Section {
                    HStack(spacing: 12) {
                        statusGlyph("checkmark.circle", color: palette.ok)
                        message(result, color: palette.ink)
                    }.accessibilityElement(children: .combine).accessibilityIdentifier("cache.result")
                }
            }
            if let error {
                Section {
                    HStack(spacing: 12) {
                        statusGlyph("exclamationmark.triangle", color: palette.bad)
                        message(error, color: palette.bad).accessibilityIdentifier("cache.error")
                    }
                }
            }
            if !store.cacheBackups.isEmpty {
                Section {
                    ForEach(Array(store.cacheBackups.enumerated()), id: \.element) { index, url in
                        ShareLink(item: url) {
                            HStack(spacing: 12) {
                                RowGlyph(symbol: "square.and.arrow.up")
                                rowTitle(index == 0 ? "导出最近一次原缓存" : "导出更早的原缓存 \(index + 1)")
                            }
                        }.accessibilityIdentifier("cache.backup.\(index)")
                    }
                } header: { EloSettingsSectionHeader("修复备份") } footer: {
                    EloSettingsSectionFooter("备份保留在这台 iPhone，重开应用后仍可导出。可能包含任务内容和未发送的草稿，请自行选择保存位置。")
                }
            }
        }.listRowBackground(palette.settingsCard) }
        .eloSettingsListChrome()
        .navigationTitle("存储").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.disabled(busy).accessibilityIdentifier("cache.done") } }
        .navigationBarBackButtonHidden(busy)
        .interactiveDismissDisabled(busy)
        .onChange(of: store.connectionGeneration) { _, _ in
            result = nil
            error = nil
            confirmingRepair = false
        }
        .confirmationDialog("修复这台 iPhone 的缓存？", isPresented: $confirmingRepair, titleVisibility: .visible) {
            Button("备份并修复") {
                Task {
                    let generation = store.connectionGeneration
                    do {
                        try await store.repairRemoteCache()
                        guard generation == store.connectionGeneration else { return }
                        result = "缓存已修复，手机设置和草稿可以正常保存。"
                        error = nil
                    } catch {
                        guard generation == store.connectionGeneration else { return }
                        self.error = "修复未完成：\(error.localizedDescription)\n请检查连接或可用存储空间后重试。"
                    }
                }
            }.accessibilityIdentifier("cache.confirmRepair")
            Button("取消", role: .cancel) { }
        } message: { Text("Mac 上的任务、讨论和主机不受影响。原文件中无法读取的草稿与设置只保留在备份里。") }
    }

    // MARK: - Row Building Blocks

    private func rowTitle(_ text: String) -> some View {
        Text(text).font(EloTypography.settingsRow).tracking(EloTypography.settingsRowTracking).foregroundStyle(palette.ink)
    }
    /// A button's title. It takes the list tint, so the system can grey it out while the button is disabled.
    private func actionTitle(_ text: String) -> some View {
        Text(text).font(EloTypography.settingsButton).tracking(EloTypography.settingsRowTracking)
    }
    private func message(_ text: String, color: Color) -> some View {
        Text(text).font(EloTypography.settingsValue).foregroundStyle(color)
            .lineSpacing(1.5).fixedSize(horizontal: false, vertical: true)
    }
    /// A coloured glyph in the same 22 pt column as `RowGlyph`.
    private func statusGlyph(_ symbol: String, color: Color) -> some View {
        Image(systemName: symbol).font(.system(size: 16.5, weight: .regular)).foregroundStyle(color)
            .frame(width: 22).accessibilityHidden(true)
    }
    /// A save failure, set under the status row and in its text column.
    private func issueRow(_ text: String) -> some View {
        HStack(spacing: 12) {
            statusGlyph("exclamationmark.triangle", color: palette.bad)
            message(text, color: palette.bad)
        }
    }

    private func retrySaving() async {
        guard !busy else { return }
        saving = true
        defer { saving = false }
        error = nil
        result = nil
        let generation = store.connectionGeneration
        await drafts.flushAndWait()
        if uploads.storageError != nil { await uploads.retrySaving() }
        guard generation == store.connectionGeneration else { return }
        do {
            if !store.cacheNeedsRepair && store.persistenceError != nil { try await store.retrySavingRemoteCache() }
            if !hasLocalIssue && !store.cacheNeedsRepair { result = "修改已保存到这台 iPhone。" }
        } catch { self.error = error.localizedDescription }
    }
}

/// The settings entry lists all local bytes even when the original Mac or
/// Agent is gone. From Chat, show only files that the user can move here.
struct PendingAttachmentManager: View {
    @Environment(WorkspaceStore.self) private var store
    private let queue = AttachmentUploadQueue.shared
    var destination: ConversationScope?
    var currentScope: (() -> ConversationScope?)?

    private struct Confirmation: Identifiable {
        let item: QueuedAttachmentItem
        let target: ConversationScope?
        let generation: UUID
        var id: UUID { item.id }
    }

    @State private var confirmation: Confirmation?
    @State private var busy = false
    @State private var error: String?

    private var pending: [QueuedAttachmentItem] {
        queue.items.filter { item in
            guard let destination else { return item.status != .uploaded }
            return item.canAdopt(into: destination)
        }
    }

    var body: some View {
        List {
            if let error { Text(error).foregroundStyle(.red) }
            if let error = queue.storageError { Text(error).foregroundStyle(.red) }
            if pending.isEmpty { Text("没有待处理的附件") }
            ForEach(pending) { item in
                Section {
                    VStack(alignment: .leading, spacing: 5) {
                        Text(item.fileName)
                        Text(ByteCountFormatter.string(fromByteCount: Int64(item.byteCount), countStyle: .file))
                        Text(item.createdAt, format: .dateTime.year().month().day().hour().minute())
                        if let scope = item.scope {
                            Text("原配对 \(scope.pairingKey.prefix(10)) · 主机 \(scope.hostID)")
                            Text("原 Agent \(scope.agentSessionID ?? scope.transcriptIdentity ?? "未知")")
                        } else {
                            Text("旧版附件，原配对和主机未知")
                        }
                        Text("会话 \(item.sessionID)")
                        if item.status == .uploading { Text("上传中") }
                        if let message = item.lastError { Text(message) }
                    }
                    .font(.footnote)
                    .textSelection(.enabled)
                    if item.status != .uploading, let session = store.conversationScope(item.sessionID),
                       item.scope == nil || item.scope?.session == session {
                        Button("核对并认领到当前 Agent") { Task { await prepareAdoption(item) } }
                    }
                    Button("删除本地附件", role: .destructive) {
                        confirmation = Confirmation(item: item, target: nil, generation: store.connectionGeneration)
                    }
                }
            }
        }
        .navigationTitle("待上传附件")
        .navigationBarTitleDisplayMode(.inline)
        .disabled(busy)
        .overlay { if busy { ProgressView() } }
        .alert(item: $confirmation) { action in
            guard let scope = action.target else {
                return Alert(title: Text("删除 \(action.item.fileName)？"),
                             message: Text("仅删除本机队列和文件，无法撤回已传到 Mac 的副本。"),
                             primaryButton: .destructive(Text("删除")) {
                                 Task { await queue.remove(id: action.item.id) }
                             }, secondaryButton: .cancel())
            }
            return Alert(title: Text("确认认领 \(action.item.fileName)？"),
                         message: Text("配对 \(scope.pairingKey.prefix(10)) · 主机 \(scope.hostID) · 会话 \(scope.sessionID)\nAgent \(scope.agentSessionID ?? scope.transcriptIdentity ?? "")\n认领后仍需回到聊天手动上传。"),
                         primaryButton: .default(Text("确认认领")) { Task { await adopt(action, into: scope) } },
                         secondaryButton: .cancel())
        }
    }

    private func target(for item: QueuedAttachmentItem) async throws -> ConversationScope {
        if let currentScope {
            guard let scope = currentScope(), scope == destination else { throw MacError.disconnected }
            return scope
        }
        // Settings has no live chat model. Ask the original host directly
        // instead of trusting cached transcript previews or a session name.
        guard let session = store.conversationScope(item.sessionID),
              item.scope == nil || item.scope?.session == session else { throw MacError.disconnected }
        let page = try await store.command("mobile:session-chat", input: [
            "hostId": .string(session.hostID), "sessionId": .string(item.sessionID), "cursor": "", "tail": true
        ])
        guard page["available"].bool,
              let scope = store.conversationScope(item.sessionID, transcriptIdentity: page["identity"].string,
                                                  agentSessionID: page["agentSessionID"].string),
              scope.session == session, scope.isAgent else { throw MacError.disconnected }
        return scope
    }

    private func prepareAdoption(_ item: QueuedAttachmentItem) async {
        let generation = store.connectionGeneration
        busy = true
        error = nil
        defer { busy = false }
        do {
            let scope = try await target(for: item)
            guard generation == store.connectionGeneration else { throw MacError.disconnected }
            guard item.canAdopt(into: scope) else {
                error = "已属于当前 Agent，请回到聊天手动上传。"
                return
            }
            confirmation = Confirmation(item: item, target: scope, generation: generation)
        } catch { self.error = "无法确认当前 Agent，请重新连接原会话后再试。" }
    }

    private func adopt(_ action: Confirmation, into scope: ConversationScope) async {
        busy = true
        defer { busy = false }
        guard action.generation == store.connectionGeneration,
              (try? await target(for: action.item)) == scope,
              await queue.adopt(action.item, into: scope, isCurrent: {
                  action.generation == store.connectionGeneration &&
                      store.conversationScope(scope.sessionID) == scope.session &&
                      (currentScope == nil || currentScope?() == scope)
              }) else {
            error = "附件或目标会话已变化，或本地保存失败。请重新核对。"
            return
        }
        error = nil
    }
}
