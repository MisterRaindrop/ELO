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
        Form { Group {
            Section {
                Label(store.cacheNeedsRepair ? "手机缓存需要修复" : needsSave ? "修改尚未保存" : "手机存储正常",
                      systemImage: store.cacheNeedsRepair || needsSave ? "exclamationmark.triangle" : "checkmark.circle")
                    .font(.headline).accessibilityIdentifier("cache.status")
                Text("\(store.macName) 的主机和任务保存在 Mac；这台 iPhone 保存显示缓存、聚焦、草稿和助手选项。")
                    .font(.subheadline).foregroundStyle(.secondary)
                if let issue = store.persistenceError { Text(issue).font(.footnote).foregroundStyle(.red) }
                if let issue = drafts.saveError { Text(issue).font(.footnote).foregroundStyle(.red) }
                if let issue = uploads.storageError { Text(issue).font(.footnote).foregroundStyle(.red) }
            }
            if store.cacheNeedsRepair {
                Section {
                    Button {
                        error = nil
                        result = nil
                        confirmingRepair = true
                    } label: {
                        HStack {
                            Text(store.isRepairingCache ? "正在同步与修复…" : "修复手机缓存")
                            Spacer()
                            if store.isRepairingCache { ProgressView() }
                        }
                    }.disabled(!store.canRepairCache || busy).accessibilityIdentifier("cache.repair")
                } footer: {
                    if MobileDataSaver.shared.isOffline {
                        Text("当前离线。连接 Mac 后可修复缓存，已有备份仍可导出。")
                    }
                    Text("先读取 Mac 最新数据，再备份原缓存并重建。当前页面里仍可用的手机设置与草稿会保留；原文件中无法读取的内容不会自动恢复。若曾提交任务但没收到结果，请先在 Mac 核对，避免重复创建。")
                }
            }
            if hasLocalIssue || (!store.cacheNeedsRepair && store.persistenceError != nil) {
                Section {
                    Button(saving ? "正在保存…" : "重试保存") { Task { await retrySaving() } }
                        .disabled(busy).accessibilityIdentifier("cache.retrySave")
                }
            }
            let pending = uploads.items.filter { $0.status != .uploaded }.count
            if pending > 0 {
                Section {
                    Label("待上传附件 \(pending) 个", systemImage: "arrow.up.doc")
                        .accessibilityIdentifier("cache.pendingUploads")
                } footer: {
                    Text("附件保存在这台 iPhone。回到原会话可重试或删除。上传结果未确认时，请先在 Mac 核对。")
                }
            }
            if let result, !needsSave { Section { Label(result, systemImage: "checkmark.circle").foregroundStyle(.green).accessibilityIdentifier("cache.result") } }
            if let error { Section { Text(error).foregroundStyle(.red).accessibilityIdentifier("cache.error") } }
            if !store.cacheBackups.isEmpty {
                Section {
                    ForEach(Array(store.cacheBackups.enumerated()), id: \.element) { index, url in
                        ShareLink(item: url) {
                            Label(index == 0 ? "导出最近一次原缓存" : "导出更早的原缓存 \(index + 1)", systemImage: "square.and.arrow.up")
                        }.accessibilityIdentifier("cache.backup.\(index)")
                    }
                } header: { Text("修复备份") } footer: {
                    Text("备份保留在这台 iPhone，重开应用后仍可导出。可能包含任务内容和未发送的草稿，请自行选择保存位置。")
                }
            }
        }.listRowBackground(palette.card) }.scrollContentBackground(.hidden).background(palette.background)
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
            if !store.cacheNeedsRepair && store.persistenceError != nil { try store.retrySavingRemoteCache() }
            if !hasLocalIssue && !store.cacheNeedsRepair { result = "修改已保存到这台 iPhone。" }
        } catch { self.error = error.localizedDescription }
    }
}
