import MoshiCore
import SwiftUI
import UIKit

/// Formatting summary for a completed checkpoint restore confirmation banner.
struct CheckpointRestoreConfirmation: Equatable, Sendable {
    let restoredLabel: String
    let restoredID: String
    let safetyBackupID: String?
    let safetyBackupTreeHash: String?

    init(response: SessionCheckpointRestoreResponse) {
        self.restoredLabel = response.restored.label.isEmpty ? "工作区快照" : response.restored.label
        self.restoredID = response.restored.id
        self.safetyBackupID = response.safetyBackup?.id
        self.safetyBackupTreeHash = response.safetyBackup?.treeHash
    }
}

/// Lists Git shadow checkpoints for a session, lets the user inspect diffs since a checkpoint,
/// manually capture a checkpoint, or safely restore the working tree via a two-step confirmation
/// with an automatic safety backup.
struct SessionCheckpointSheet: View {
    let sessionID: String
    let hostID: String
    let directory: String
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var checkpoints: [WaveAModels.SessionCheckpoint] = []
    @State private var loading = false
    @State private var busy = false
    @State private var error: String?
    @State private var notice: String?
    @State private var restoreConfirmation: CheckpointRestoreConfirmation?
    @State private var copiedBackupID = false
    @State private var inspectedDiff: SessionCheckpointDiffResponse?
    @State private var restoreAfterPreview: WaveAModels.SessionCheckpoint?
    @State private var loadingDiffID: String?
    @State private var restoreStepOneTarget: WaveAModels.SessionCheckpoint?
    @State private var restoreStepTwoTarget: WaveAModels.SessionCheckpoint?

    var body: some View {
        NavigationStack {
            Group {
                if !SessionCheckpointClient.isSupported(store) {
                    ContentUnavailableView(
                        "需要更新 Mac 端 ELO",
                        systemImage: "clock.arrow.circlepath",
                        description: Text("请升级 Mac 端 ELO 以使用会话 Checkpoint 一键回滚。")
                    )
                } else if loading && checkpoints.isEmpty {
                    ProgressView("正在加载快照…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    List {
                        if let restoreConfirmation {
                            Section {
                                restoreConfirmationBanner(restoreConfirmation)
                                    .listRowBackground(palette.okBackground)
                            }
                        }
                        if let notice {
                            Section {
                                Label(notice, systemImage: "checkmark.circle.fill")
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(palette.ok)
                                    .listRowBackground(palette.card)
                            }
                        }
                        if let error {
                            Section {
                                ErrorText(text: error)
                                    .listRowBackground(palette.card)
                            }
                        }
                        if checkpoints.isEmpty {
                            ContentUnavailableView(
                                "暂无工作区快照",
                                systemImage: "clock.arrow.trianglehead.counterclockwise.rotate.90",
                                description: Text("每轮发消息前会自动创建影子快照，也可以点右上角手动记录当前状态。")
                            )
                            .listRowBackground(Color.clear)
                        } else {
                            Section {
                                ForEach(checkpoints) { checkpoint in
                                    checkpointRow(checkpoint)
                                        .listRowBackground(palette.card)
                                }
                            } header: {
                                Text("历史快照（不污染 Git 提交记录）")
                            } footer: {
                                Text("回滚前会自动保存一份「回滚前自动备份」，随时可以撤销回滚。")
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                    .scrollContentBackground(.hidden)
                    .background(palette.background)
                    .refreshable { await load() }
                }
            }
            .navigationTitle("快照与回滚")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                if store.capabilities.contains("mobile:checkpoint-create") {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            Task { await createManual() }
                        } label: {
                            if busy {
                                ProgressView().controlSize(.small)
                            } else {
                                Label("立即快照", systemImage: "plus.circle")
                            }
                        }
                        .disabled(busy || loading)
                    }
                }
            }
            .task { await load() }
            .sheet(item: Binding(
                get: { inspectedDiff.map { CheckpointDiffWrapper(response: $0) } },
                set: { if $0 == nil { inspectedDiff = nil } }
            ), onDismiss: {
                if let target = restoreAfterPreview {
                    restoreAfterPreview = nil
                    restoreStepOneTarget = target
                }
            }) { wrapper in
                CheckpointDiffPreviewSheet(
                    response: wrapper.response,
                    onRequestRestore: {
                        restoreAfterPreview = wrapper.response.checkpoint
                        inspectedDiff = nil
                    }
                )
                .environment(\.moshiPalette, palette)
            }
            // Step 1 of two-step restore confirmation: review target & automatic safety backup guarantee.
            .confirmationDialog(
                "准备回滚工作区（第 1 / 2 步）",
                isPresented: Binding(
                    get: { restoreStepOneTarget != nil },
                    set: { if !$0 { restoreStepOneTarget = nil } }
                ),
                titleVisibility: .visible,
                presenting: restoreStepOneTarget
            ) { target in
                Button("继续进入最终确认（将自动创建安全备份）", role: .destructive) {
                    restoreStepOneTarget = nil
                    restoreStepTwoTarget = target
                }
                Button("取消", role: .cancel) {
                    restoreStepOneTarget = nil
                }
            } message: { target in
                Text("即将把当前工作区恢复到「\(target.label.isEmpty ? "工作区快照" : target.label)」（\(String(target.treeHash.prefix(8)))）。执行前会自动捕获一份安全备份（Safety Backup），可随时撤销回滚。")
            }
            // Step 2 of two-step restore confirmation: explicit final destructive confirmation.
            .alert(
                "最终确认回滚？（第 2 / 2 步）",
                isPresented: Binding(
                    get: { restoreStepTwoTarget != nil },
                    set: { if !$0 { restoreStepTwoTarget = nil } }
                ),
                presenting: restoreStepTwoTarget
            ) { target in
                Button("取消", role: .cancel) {
                    restoreStepTwoTarget = nil
                }
                Button("确认立即回滚", role: .destructive) {
                    restoreStepTwoTarget = nil
                    Task { await restore(target) }
                }
            } message: { target in
                Text("确认将工作区覆盖为「\(target.label.isEmpty ? "工作区快照" : target.label)」？系统会先保存自动安全备份并返回备份 ID。")
            }
        }
    }

    private func restoreConfirmationBanner(_ info: CheckpointRestoreConfirmation) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "checkmark.shield.fill")
                    .foregroundStyle(palette.ok)
                    .font(.subheadline.weight(.semibold))
                VStack(alignment: .leading, spacing: 3) {
                    Text("已回滚到「\(info.restoredLabel)」")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                    if let backupID = info.safetyBackupID, !backupID.isEmpty {
                        Text("已自动创建安全备份 · Backup ID:")
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                        HStack(spacing: 6) {
                            Text(backupID)
                                .font(.caption.monospaced().weight(.semibold))
                                .foregroundStyle(palette.ok)
                                .textSelection(.enabled)
                                .lineLimit(1)
                            if let hash = info.safetyBackupTreeHash, !hash.isEmpty {
                                Text("(\(String(hash.prefix(8))))")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(palette.secondary)
                            }
                            Spacer(minLength: 4)
                            Button {
                                UIPasteboard.general.string = backupID
                                Haptics.success()
                                copiedBackupID = true
                                Task {
                                    try? await Task.sleep(for: .seconds(2))
                                    copiedBackupID = false
                                }
                            } label: {
                                Label(copiedBackupID ? "已复制" : "复制 ID", systemImage: copiedBackupID ? "checkmark" : "doc.on.doc")
                                    .font(.caption2.weight(.semibold))
                                    .labelStyle(.titleAndIcon)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.mini)
                        }
                    } else {
                        Text("工作区已恢复至快照 \(info.restoredID)。")
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                    }
                }
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("checkpoint.restoreBanner")
    }

    private func checkpointRow(_ checkpoint: WaveAModels.SessionCheckpoint) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(checkpoint.label.isEmpty ? "工作区快照" : checkpoint.label)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
                Spacer()
                Text(Date(timeIntervalSince1970: checkpoint.createdAt / 1000), style: .relative)
                    .font(.caption2)
                    .foregroundStyle(palette.secondary)
            }
            HStack(spacing: 8) {
                if !checkpoint.branch.isEmpty {
                    Label(checkpoint.branch, systemImage: "arrow.triangle.branch")
                        .font(.caption2.monospaced())
                        .foregroundStyle(palette.secondary)
                }
                Text(String(checkpoint.treeHash.prefix(8)))
                    .font(.caption2.monospaced())
                    .foregroundStyle(palette.faint)
                if !checkpoint.summary.isEmpty {
                    Text(checkpoint.summary)
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
            }
            HStack(spacing: 10) {
                if store.capabilities.contains("mobile:checkpoint-diff") {
                    Button {
                        Task { await inspect(checkpoint) }
                    } label: {
                        if loadingDiffID == checkpoint.id {
                            ProgressView().controlSize(.mini)
                        } else {
                            Label("查看此后改动", systemImage: "doc.text.magnifyingglass")
                                .font(.caption.weight(.medium))
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(busy || loadingDiffID != nil)
                }

                if store.capabilities.contains("mobile:checkpoint-restore") {
                    Button(role: .destructive) {
                        restoreStepOneTarget = checkpoint
                    } label: {
                        Label("回滚到此快照", systemImage: "arrow.uturn.backward")
                            .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(busy)
                }
            }
            .padding(.top, 2)
        }
        .padding(.vertical, 4)
    }

    private func load() async {
        guard SessionCheckpointClient.isSupported(store), !loading else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            checkpoints = try await SessionCheckpointClient.list(
                store: store, sessionID: sessionID, hostID: hostID, directory: directory
            )
        } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }

    private func createManual() async {
        guard !busy else { return }
        busy = true
        error = nil
        notice = nil
        defer { busy = false }
        do {
            let created = try await SessionCheckpointClient.create(
                store: store, sessionID: sessionID, hostID: hostID, directory: directory, label: "手动快照"
            )
            MoshiHaptics.play(.send)
            notice = "已创建快照（\(String(created.treeHash.prefix(8)))）"
            await load()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func inspect(_ checkpoint: WaveAModels.SessionCheckpoint) async {
        guard loadingDiffID == nil else { return }
        loadingDiffID = checkpoint.id
        error = nil
        defer { loadingDiffID = nil }
        do {
            inspectedDiff = try await SessionCheckpointClient.diff(store: store, checkpointID: checkpoint.id)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func restore(_ checkpoint: WaveAModels.SessionCheckpoint) async {
        guard !busy else { return }
        busy = true
        error = nil
        notice = nil
        copiedBackupID = false
        defer { busy = false }
        do {
            let result = try await SessionCheckpointClient.restore(store: store, checkpointID: checkpoint.id)
            MoshiHaptics.play(.send)
            restoreConfirmation = CheckpointRestoreConfirmation(response: result)
            await load()
        } catch {
            MoshiHaptics.play(.errorOrAbort)
            self.error = error.localizedDescription
        }
    }
}

private struct CheckpointDiffWrapper: Identifiable {
    let response: SessionCheckpointDiffResponse
    var id: String { response.checkpoint.id }
}

private struct CheckpointDiffPreviewSheet: View {
    let response: SessionCheckpointDiffResponse
    let onRequestRestore: () -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 10) {
                        Label("\(response.filesChanged) 个文件变更", systemImage: "doc.on.doc")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.ink)
                        Text("+\(response.insertions)")
                            .font(.caption.monospaced().weight(.semibold))
                            .foregroundStyle(palette.ok)
                        Text("−\(response.deletions)")
                            .font(.caption.monospaced().weight(.semibold))
                            .foregroundStyle(palette.bad)
                        Spacer()
                        if response.truncated {
                            Label("128 KiB 截断", systemImage: "scissors")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(palette.need)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(palette.needBackground, in: Capsule())
                                .overlay(Capsule().strokeBorder(palette.needLine, lineWidth: 0.5))
                                .accessibilityIdentifier("checkpoint.diff.truncatedBadge")
                        }
                    }
                    .padding(12)
                    .background(palette.card, in: .rect(cornerRadius: 12))

                    if response.truncated {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.caption)
                                .foregroundStyle(palette.need)
                                .padding(.top, 1)
                            Text("差异内容超过 128 KiB 上限，已截断仅展示前 128 KiB。")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(palette.need)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(palette.needBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(palette.needLine, lineWidth: 0.5))
                    }

                    if response.diff.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        ContentUnavailableView(
                            "工作区与该快照完全一致",
                            systemImage: "checkmark.seal",
                            description: Text("自此快照以来没有新的文件改动。")
                        )
                        .padding(.top, 24)
                    } else {
                        ScrollView(.horizontal, showsIndicators: true) {
                            VStack(alignment: .leading, spacing: 1) {
                                ForEach(Array(response.diff.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
                                    Text(line.isEmpty ? " " : line)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(lineColor(line))
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 1)
                                        .background(lineBackground(line))
                                }
                            }
                            .padding(.vertical, 6)
                        }
                        .background(palette.codeBackground, in: .rect(cornerRadius: 12))
                        .textSelection(.enabled)
                    }
                }
                .padding(14)
            }
            .background(palette.background)
            .navigationTitle("快照后变更")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                if response.filesChanged > 0 {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("回滚到此快照", role: .destructive, action: onRequestRestore)
                    }
                }
            }
        }
    }

    private func lineColor(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return palette.ok }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return palette.bad }
        if line.hasPrefix("@@") || line.hasPrefix("diff ") { return palette.link }
        return palette.secondary
    }

    private func lineBackground(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return palette.ok.opacity(0.1) }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return palette.bad.opacity(0.1) }
        return .clear
    }
}
