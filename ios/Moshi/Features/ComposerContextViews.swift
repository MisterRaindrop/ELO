import SwiftUI
import UIKit
import MoshiCore

/// Compact horizontal strip above the chat composer showing `@file` context chips,
/// folded clipboard snippets, and pending weak-network attachment uploads.
struct ComposerContextChipsBar: View {
    @Binding var attachments: [ComposerContextAttachment]
    let scope: ConversationScope?
    let currentScope: () -> ConversationScope?
    var onRetryUpload: ((QueuedAttachmentItem) -> Void)? = nil
    @State private var managing = false
    @State private var confirmingRetry: QueuedAttachmentItem?

    @Environment(\.moshiPalette) private var palette
    private let uploadQueue = AttachmentUploadQueue.shared

    var body: some View {
        let queued = scope.map { target in
            uploadQueue.items(for: target).filter { $0.status != .uploaded }
        } ?? []
        let recoverable = scope.map { target in
            uploadQueue.items.contains { $0.canAdopt(into: target) }
        } ?? false
        if !attachments.isEmpty || !queued.isEmpty || recoverable {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(attachments) { item in
                        HStack(spacing: 5) {
                            Image(systemName: item.kind == .file ? "doc.text" : "text.alignleft")
                                .font(.caption2.weight(.semibold))
                            Text(item.title)
                                .font(.caption2.weight(.medium))
                                .lineLimit(1)
                            Button {
                                MoshiHaptics.play(.selection)
                                attachments.removeAll { $0.id == item.id }
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 9, weight: .bold))
                                    .padding(3)
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(palette.fill, in: Capsule())
                        .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.75))
                        .foregroundStyle(palette.ink)
                    }

                    if recoverable, let scope {
                        Button("核对历史附件") { managing = true }
                            .sheet(isPresented: $managing) {
                                NavigationStack {
                                    PendingAttachmentManager(destination: scope, currentScope: currentScope)
                                        .toolbar { Button("完成") { managing = false } }
                                }
                            }
                    }
                    ForEach(queued) { item in
                        HStack(spacing: 5) {
                            Button {
                                if item.status == .failed { confirmingRetry = item }
                                else if item.status == .queued { onRetryUpload?(item) }
                            } label: {
                                HStack(spacing: 5) {
                                    switch item.status {
                                    case .uploading:
                                        ProgressView().controlSize(.mini)
                                    case .failed:
                                        Image(systemName: "exclamationmark.arrow.trianglehead.2.clockwise.rotate.90")
                                            .font(.caption2)
                                            .foregroundStyle(.orange)
                                    case .queued:
                                        Image(systemName: "clock.arrow.circlepath")
                                            .font(.caption2)
                                            .foregroundStyle(palette.secondary)
                                    case .uploaded:
                                        Image(systemName: "checkmark.circle.fill")
                                            .font(.caption2)
                                            .foregroundStyle(.green)
                                    }
                                    Text(item.fileName)
                                        .font(.caption2.weight(.medium))
                                        .lineLimit(1)
                                }
                            }
                            .disabled(item.status == .uploading)
                            Button {
                                Task { await uploadQueue.remove(id: item.id) }
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 9, weight: .bold))
                                    .padding(3)
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(palette.card, in: Capsule())
                        .overlay(
                            Capsule().strokeBorder(
                                item.status == .failed ? Color.orange.opacity(0.6) : palette.line,
                                lineWidth: 0.75
                            )
                        )
                        .foregroundStyle(palette.ink)
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 2)
            }
            .alert(item: $confirmingRetry) { item in
                Alert(title: Text("重新上传 \(item.fileName)？"),
                      message: Text("上次上传可能已完成。重试会在 Mac 上使用新的文件名，请先核对。"),
                      primaryButton: .default(Text("重新上传")) {
                          guard item.scope == currentScope(), uploadQueue.items.contains(item) else { return }
                          onRetryUpload?(item)
                      }, secondaryButton: .cancel())
            }
        }
    }
}

/// Smart prompt banner offering to fold long clipboard code/stacktraces into a compact chip.
struct ComposerClipboardFoldBanner: View {
    let previewTitle: String
    let onAttach: () -> Void
    let onDismiss: () -> Void

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "doc.on.clipboard")
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.ink)
            Text("检测到剪贴板：\(previewTitle)")
                .font(.caption)
                .foregroundStyle(palette.secondary)
                .lineLimit(1)
            Spacer()
            Button("折叠附加") {
                MoshiHaptics.play(.selection)
                onAttach()
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(palette.fill, in: Capsule())
            .buttonStyle(.plain)

            Button {
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.secondary)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(palette.card, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.line, lineWidth: 0.75))
    }
}

/// Slash (`/`) prompt template picker shown right above the composer when typing `/...`.
struct ComposerSlashSnippetPopover: View {
    let query: String
    let onSelect: (PromptSnippet) -> Void
    let onManageSnippets: () -> Void

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        let matches = PromptSnippetStore.matching(query: query, in: PromptSnippetStore.allSnippets())
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Label("快捷指令模板", systemImage: "slash.circle")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondary)
                Spacer()
                Button("管理", action: onManageSnippets)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(palette.link)
                    .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            Divider().overlay(palette.line)

            if matches.isEmpty {
                Text("没有匹配的 `/` 模板")
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                    .padding(12)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(matches.prefix(6)) { snippet in
                            Button {
                                MoshiHaptics.play(.selection)
                                onSelect(snippet)
                            } label: {
                                HStack(spacing: 10) {
                                    Text("/\(snippet.trigger)")
                                        .font(.caption.monospaced().weight(.semibold))
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(palette.fill, in: RoundedRectangle(cornerRadius: 6))
                                        .foregroundStyle(palette.ink)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(snippet.title)
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)
                                        Text(snippet.body)
                                            .font(.caption2)
                                            .foregroundStyle(palette.secondary)
                                            .lineLimit(1)
                                    }
                                    Spacer()
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .frame(maxHeight: 200)
            }
        }
        .background(palette.card, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(palette.line, lineWidth: 0.75))
    }
}

/// `@file` autocomplete popover powered by `remote-files:search`.
struct ComposerFilePickerPopover: View {
    let hostID: String
    let directory: String
    let query: String
    let onSelect: (RemoteFileSearchHit) -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var hits: [RemoteFileSearchHit] = []
    @State private var loading = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Label("引用项目文件", systemImage: "at")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondary)
                if loading {
                    ProgressView().controlSize(.mini)
                }
                Spacer()
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            Divider().overlay(palette.line)

            if hits.isEmpty && !loading {
                Text(query.isEmpty ? "输入文件名关键字搜索…" : "未找到匹配文件")
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                    .padding(12)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(hits.prefix(6)) { hit in
                            Button {
                                MoshiHaptics.play(.selection)
                                onSelect(hit)
                            } label: {
                                HStack(spacing: 8) {
                                    MoshiFileTypeIcon(path: hit.name, isDirectory: false, size: 18)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(hit.name)
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)
                                        Text(hit.relativePath)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(palette.secondary)
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                    }
                                    Spacer()
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .frame(maxHeight: 200)
            }
        }
        .background(palette.card, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(palette.line, lineWidth: 0.75))
        .task(id: query) {
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !directory.isEmpty, RemoteGitActionsClient.canSearchFiles(store: store, hostID: hostID) else {
                hits = []
                return
            }
            loading = true
            defer { loading = false }
            try? await Task.sleep(for: .milliseconds(140))
            guard !Task.isCancelled else { return }
            let effectiveQuery = trimmed.isEmpty ? "." : trimmed
            hits = (try? await RemoteGitActionsClient.searchFiles(
                store: store,
                hostID: hostID,
                directory: directory,
                query: effectiveQuery
            )) ?? []
        }
    }
}

/// Sheet to add or remove custom `/` slash prompt templates.
struct PromptSnippetManagerSheet: View {
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var custom: [PromptSnippet] = PromptSnippetStore.loadCustom()
    @State private var trigger = ""
    @State private var title = ""
    @State private var bodyText = ""

    var body: some View {
        NavigationStack {
            List {
                Section("新增自定义模板") {
                    TextField("触发词（不含 /，如 perf）", text: $trigger)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("简短标题", text: $title)
                    TextField("完整提示词内容", text: $bodyText, axis: .vertical)
                        .lineLimit(2...5)
                    Button("保存模板") {
                        let snippet = PromptSnippet(
                            trigger: trigger,
                            title: title.isEmpty ? trigger : title,
                            body: bodyText
                        )
                        guard !snippet.trigger.isEmpty, !snippet.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                        custom.append(snippet)
                        PromptSnippetStore.saveCustom(custom)
                        MoshiHaptics.play(.buildSucceeded)
                        trigger = ""; title = ""; bodyText = ""
                    }
                    .disabled(trigger.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                if !custom.isEmpty {
                    Section("我的模板") {
                        ForEach(custom) { item in
                            VStack(alignment: .leading, spacing: 3) {
                                Text("/\(item.trigger) · \(item.title)").font(.subheadline.weight(.semibold))
                                Text(item.body).font(.caption).foregroundStyle(palette.secondary).lineLimit(2)
                            }
                        }
                        .onDelete { offsets in
                            custom.remove(atOffsets: offsets)
                            PromptSnippetStore.saveCustom(custom)
                        }
                    }
                }

                Section("内置模板") {
                    ForEach(PromptSnippetStore.builtIns) { item in
                        VStack(alignment: .leading, spacing: 3) {
                            Text("/\(item.trigger) · \(item.title)").font(.subheadline.weight(.medium))
                            Text(item.body).font(.caption).foregroundStyle(palette.secondary).lineLimit(2)
                        }
                    }
                }
            }
            .navigationTitle("快捷指令模板")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
    }
}
