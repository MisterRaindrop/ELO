import MoshiCore
import SwiftUI

/// Session Artifacts drawer & persistent Project Notes panel (#12).
/// Combines instant local Markdown/Mermaid/Code extraction with Mac-backed artifacts and project notes.
struct ArtifactsAndNotesSheet: View {
    let sessionID: String
    let hostID: String
    let projectPath: String
    let transcriptEntries: [AgentTranscriptEntry]
    var embedded = false
    var onJumpToMessage: ((String) -> Void)? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    private enum Tab: String, CaseIterable { case artifacts = "产出物", notes = "持久笔记" }

    @State private var tab: Tab = .artifacts
    @State private var remoteArtifacts: [ArtifactItem] = []
    @State private var notes: [ProjectNote] = []
    @State private var loadingArtifactsScope: LoadScope?
    @State private var loadingNotesScope: LoadScope?
    @State private var artifactError: String?
    @State private var noteError: String?
    @State private var selectedArtifact: ArtifactItem?
    @State private var editingNote: NoteDraft?
    @State private var draftToPin: NoteDraft?
    @State private var mutatingNotesScope: LoadScope?
    @State private var loadedScope: LoadScope?
    @State private var savedToast: String?

    private var noteProjectPath: String {
        projectPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "global" : projectPath
    }

    private var loadingArtifacts: Bool { loadingArtifactsScope == scope }
    private var loadingNotes: Bool { loadingNotesScope == scope }
    private var noteActionsBusy: Bool { mutatingNotesScope == scope || loadingNotes }
    private var canSaveNotes: Bool { ArtifactsNotesClient.supportsNoteSave(store) }

    private struct LoadScope: Equatable {
        let client: ObjectIdentifier?
        let instance: String?
        let session: String
        let project: String
        let artifacts: Bool
        let notes: Bool
    }

    private var scope: LoadScope {
        .init(client: store.macClient.map(ObjectIdentifier.init), instance: store.remoteInstanceID,
              session: sessionID, project: noteProjectPath,
              artifacts: ArtifactsNotesClient.supportsArtifacts(store), notes: ArtifactsNotesClient.supportsNotes(store))
    }

    var body: some View {
        if embedded {
            content
        } else {
            NavigationStack {
                content
                    .navigationTitle("产出物与笔记")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("关闭") { dismiss() }
                        }

                    }
            }
        }
    }

    private var content: some View {
        VStack(spacing: 0) {
            Picker("分类", selection: $tab) {
                ForEach(Tab.allCases, id: \.self) { t in
                    Text(t.rawValue).tag(t)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)

            if let savedToast {
                Label(savedToast, systemImage: "checkmark.circle.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ok)
                    .padding(.vertical, 4)
            }

            if tab == .artifacts {
                artifactsList
            } else {
                notesList
            }
        }
        .background(palette.background)
        .task(id: scope) {
            if loadedScope != scope {
                if let previous = loadedScope,
                   previous.client != scope.client || previous.instance != scope.instance
                   || previous.session != scope.session || previous.project != scope.project {
                    selectedArtifact = nil
                    draftToPin = nil
                    editingNote = nil
                }
                loadedScope = scope
                remoteArtifacts = []
                notes = []
                artifactError = nil
                noteError = nil
                savedToast = nil
            }
            async let artifacts: Void = loadRemoteArtifacts()
            async let notes: Void = loadNotes()
            _ = await (artifacts, notes)
        }
        .task(id: savedToast) {
            guard savedToast != nil else { return }
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            savedToast = nil
        }
        .sheet(item: $selectedArtifact, onDismiss: {
            if let draftToPin {
                editingNote = draftToPin
                self.draftToPin = nil
            }
        }) { artifact in
            ArtifactPreviewSheet(
                artifact: artifact,
                file: artifact.filePath.map { .init(hostID: hostID, path: $0, workingDirectory: projectPath) },
                canPinToNotes: canSaveNotes && !artifact.content.isEmpty,
                onPinToNotes: {
                    draftToPin = NoteDraft(title: artifact.title, content: artifact.content, tagsText: artifact.kind)
                    selectedArtifact = nil
                }
            )
            .environment(\.moshiPalette, palette)
        }
        .sheet(item: $editingNote) { draft in
            ProjectNoteEditorSheet(draft: draft, onSave: saveNote)
            .environment(\.moshiPalette, palette)
        }
    }

    private var artifactsList: some View {
        let displayedArtifacts = LocalArtifactExtractor.merge(
            remote: remoteArtifacts, local: LocalArtifactExtractor.extract(from: transcriptEntries)
        )
        let loadedMessages = onJumpToMessage == nil ? [] : Set(transcriptEntries.map(\.id))
        return List {
            if let artifactError {
                ErrorText(text: artifactError).listRowBackground(palette.card)
            }
            if loadingArtifacts && displayedArtifacts.isEmpty {
                ProgressView("正在提取产出物…")
                    .listRowBackground(palette.card)
            } else if displayedArtifacts.isEmpty {
                ContentUnavailableView(
                    "暂无会话产出物",
                    systemImage: "doc.richtext",
                    description: Text("Agent 生成的计划书、Mermaid 架构图、长代码块和修改文件会自动归集到这里。")
                )
                .listRowBackground(Color.clear)
            } else {
                ForEach(displayedArtifacts) { item in
                    Button {
                        MoshiHaptics.play(.selection)
                        selectedArtifact = item
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: icon(for: item.kind))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(palette.ink)
                                .frame(width: 28, height: 28)
                                .background(palette.fill, in: RoundedRectangle(cornerRadius: 8))
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                Text(item.subtitle)
                                    .font(.caption2)
                                    .foregroundStyle(palette.secondary)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 4)
                            Text(kindBadge(item.kind))
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(palette.secondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(palette.fill, in: Capsule())
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .swipeActions(edge: .trailing) {
                        if canSaveNotes, !noteActionsBusy, !item.content.isEmpty {
                            Button("存为笔记") {
                                editingNote = NoteDraft(title: item.title, content: item.content, tagsText: item.kind)
                            }
                            .tint(palette.link)
                        }
                        if let messageId = item.messageId, loadedMessages.contains(messageId), let onJumpToMessage {
                            Button("定位消息") {
                                if !embedded { dismiss() }
                                onJumpToMessage(messageId)
                            }
                        }
                    }
                    .listRowBackground(palette.card)
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .refreshable { await loadRemoteArtifacts() }
    }

    private var notesList: some View {
        List {
            if let noteError {
                ErrorText(text: noteError)
                    .listRowBackground(palette.card)
            }
            if !ArtifactsNotesClient.supportsNotes(store) {
                ContentUnavailableView(
                    "需要更新 Mac 端 ELO",
                    systemImage: "note.text",
                    description: Text("升级 Mac 端 ELO 后可持久化保存项目级笔记并在跨会话间随时查看。")
                )
                .listRowBackground(Color.clear)
            } else if loadingNotes && notes.isEmpty {
                ProgressView("正在加载项目笔记…")
                    .listRowBackground(palette.card)
            } else if notes.isEmpty {
                ContentUnavailableView {
                    Label("暂无项目笔记", systemImage: "note.text")
                } description: {
                    Text("可以收藏产出物，或新建笔记记录架构决策与待办。")
                }
                .listRowBackground(Color.clear)
            } else {
                ForEach(notes) { note in
                    Button {
                        editingNote = NoteDraft(
                            existing: note,
                            title: note.title,
                            content: note.content,
                            tagsText: note.tags.joined(separator: ", ")
                        )
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(note.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                            Text(note.content)
                                .font(.caption)
                                .foregroundStyle(palette.secondary)
                                .lineLimit(2)
                            if !note.tags.isEmpty {
                                HStack(spacing: 4) {
                                    ForEach(Array(note.tags.prefix(4).enumerated()), id: \.offset) { _, tag in
                                        Text("#\(tag)")
                                            .font(.caption2)
                                            .foregroundStyle(palette.link)
                                    }
                                }
                            }
                        }
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSaveNotes || noteActionsBusy)
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        if ArtifactsNotesClient.supportsNoteDelete(store), !noteActionsBusy {
                            Button("删除") {
                                Task { await deleteNote(id: note.id) }
                            }
                            .tint(palette.bad)
                        }
                    }
                    .listRowBackground(palette.card)
                }
            }
            if canSaveNotes {
                Button("新建笔记", systemImage: "square.and.pencil") {
                    editingNote = NoteDraft(title: "", content: "", tagsText: "")
                }
                .disabled(noteActionsBusy)
                .listRowBackground(palette.card)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .refreshable { await loadNotes() }
    }

    private func loadRemoteArtifacts() async {
        let current = scope
        guard current.artifacts, !loadingArtifacts else { return }
        loadingArtifactsScope = current
        artifactError = nil
        defer { if loadingArtifactsScope == current { loadingArtifactsScope = nil } }
        do {
            let items = try await ArtifactsNotesClient.listArtifacts(store: store, sessionID: sessionID)
            if !Task.isCancelled, scope == current { remoteArtifacts = items }
        } catch {
            if !Task.isCancelled, scope == current { artifactError = error.localizedDescription }
        }
    }

    private func loadNotes() async {
        let current = scope
        guard current.notes, !noteActionsBusy else { return }
        loadingNotesScope = current
        noteError = nil
        defer { if loadingNotesScope == current { loadingNotesScope = nil } }
        do {
            let items = try await ArtifactsNotesClient.listNotes(store: store, projectPath: noteProjectPath)
            if !Task.isCancelled, scope == current { notes = items }
        } catch {
            if !Task.isCancelled, scope == current { noteError = error.localizedDescription }
        }
    }

    private func saveNote(_ draft: NoteDraft) async throws {
        let current = scope
        guard loadedScope == current, canSaveNotes, !noteActionsBusy else { throw NoteStateError.busy }
        mutatingNotesScope = current
        noteError = nil
        defer { if mutatingNotesScope == current { mutatingNotesScope = nil } }
        let tags: [String]
        if let note = draft.existing, draft.tagsText == note.tags.joined(separator: ", ") {
            tags = note.tags
        } else {
            tags = draft.tagsText.split(separator: ",")
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        }
        let saved = try await ArtifactsNotesClient.saveNote(
            store: store,
            id: draft.existing?.id,
            projectPath: draft.existing?.projectPath ?? noteProjectPath,
            title: draft.title.trimmingCharacters(in: .whitespacesAndNewlines),
            content: draft.content,
            tags: tags,
            sourceSessionId: draft.existing == nil ? sessionID : draft.existing?.sourceSessionId
        )
        guard scope == current else { throw NoteStateError.changedMac }
        notes.removeAll { $0.id == saved.id }
        notes.insert(saved, at: 0)
        tab = .notes
        savedToast = "笔记已保存到 Mac"
        MoshiHaptics.play(.send)
    }

    private func deleteNote(id: String) async {
        let current = scope
        guard ArtifactsNotesClient.supportsNoteDelete(store), !noteActionsBusy else { return }
        mutatingNotesScope = current
        noteError = nil
        defer { if mutatingNotesScope == current { mutatingNotesScope = nil } }
        do {
            let response = try await ArtifactsNotesClient.deleteNote(store: store, id: id)
            guard scope == current else { return }
            if response.deleted, response.id == id {
                notes.removeAll { $0.id == id }
                savedToast = nil
            } else {
                noteError = "未能删除笔记，请刷新后重试。"
            }
        } catch {
            if scope == current { noteError = error.localizedDescription }
        }
    }

    private enum NoteStateError: LocalizedError {
        case busy, changedMac

        var errorDescription: String? {
            switch self {
            case .busy: "笔记暂时无法保存，请稍后重试。"
            case .changedMac: "笔记操作期间 Mac 连接发生变化。"
            }
        }
    }

    private func icon(for kind: String) -> String {
        switch kind {
        case "mermaid": "point.3.connected.trianglepath.dotted"
        case "code": "chevron.left.forwardslash.chevron.right"
        case "file": "doc.text"
        default: "doc.richtext"
        }
    }

    private func kindBadge(_ kind: String) -> String {
        switch kind {
        case "mermaid": "Mermaid"
        case "code": "代码"
        case "file": "文件"
        default: "文档"
        }
    }
}

private struct NoteDraft: Identifiable {
    let id: String = UUID().uuidString
    var existing: ProjectNote? = nil
    var title: String
    var content: String
    var tagsText: String
}

private struct ArtifactPreviewSheet: View {
    let artifact: ArtifactItem
    let file: RemoteFilePreview.Request?
    let canPinToNotes: Bool
    let onPinToNotes: () -> Void
    @State private var openedFile: RemoteFilePreview.Request?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if artifact.kind == "markdown" {
                        ChatMarkdownView(source: artifact.content)
                    } else {
                        Text(artifact.content)
                            .font(.caption.monospaced())
                            .foregroundStyle(palette.ink)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(palette.codeBackground, in: RoundedRectangle(cornerRadius: 12))
                    }
                }
                .padding(16)
            }
            .background(palette.background)
            .navigationTitle(artifact.title)
            .sheet(item: $openedFile) { RemoteFilePreview(file: $0) }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button("复制", systemImage: "doc.on.doc") {
                        UIPasteboard.general.string = artifact.content
                        MoshiHaptics.play(.selection)
                    }
                    if let file {
                        Button("打开文件", systemImage: "doc.text.magnifyingglass") { openedFile = file }
                    }
                    if canPinToNotes {
                        Button("收藏为笔记", systemImage: "bookmark") {
                            onPinToNotes()
                        }
                    }
                }
            }
        }
    }
}

private struct ProjectNoteEditorSheet: View {
    @State var draft: NoteDraft
    let onSave: (NoteDraft) async throws -> Void
    @State private var saving = false
    @State private var error: String?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section("标题与标签") {
                    TextField("笔记标题", text: $draft.title)
                    TextField("标签（用逗号分隔，如 架构, 决策）", text: $draft.tagsText)
                }
                .listRowBackground(palette.card)
                Section("Markdown 内容") {
                    TextEditor(text: $draft.content)
                        .font(.footnote.monospaced())
                        .frame(minHeight: 220)
                }
                .listRowBackground(palette.card)
                if let error { ErrorText(text: error).listRowBackground(palette.card) }
            }
            .disabled(saving)
            .interactiveDismissDisabled(saving)
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .navigationTitle(draft.existing == nil ? "新建项目笔记" : "编辑笔记")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "保存中…" : "保存") {
                        guard !saving else { return }
                        saving = true
                        error = nil
                        Task {
                            defer { saving = false }
                            do {
                                try await onSave(draft)
                                dismiss()
                            } catch {
                                self.error = error.localizedDescription
                                MoshiHaptics.play(.errorOrAbort)
                            }
                        }
                    }
                    .disabled(saving || draft.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                              || draft.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}
