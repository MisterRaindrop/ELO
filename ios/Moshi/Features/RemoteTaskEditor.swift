import SwiftUI
import MoshiCore

struct RemoteTaskEditor: View {
    var taskID: String?
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var title = ""
    @State private var note = ""
    @State private var repo = ""
    @State private var stageID = ""
    @State private var sessionID = ""
    @State private var priority = "medium"
    @State private var completed = false
    @State private var checklist: [TaskChecklist] = []
    @State private var newItem = ""
    @State private var error: String?
    @State private var saving = false
    @State private var loaded = false
    @State private var discardConfirmation = false
    @State private var reloadConfirmation = false
    @State private var editRevision: String?
    @State private var editDeviceID: String?
    private enum Field: Hashable { case title, note, repo, checklist }
    @FocusState private var focusedField: Field?
    private var pending: TaskCreationDraft? { taskID == nil ? store.preferences.pendingTaskCreation : nil }
    var body: some View {
        Form {
            if pending != nil || error != nil {
                Section {
                    if let error { ErrorText(text: error) }
                    if taskID != nil {
                        Button("载入 Mac 最新内容") { reloadConfirmation = true }.accessibilityIdentifier("reloadTaskEdit")
                    }
                    if pending != nil {
                        Text("上次创建结果尚未确认。重试会确认同一次创建；关闭页面后仍会保留。")
                        Button("放弃这次确认", role: .destructive) { discardConfirmation = true }.disabled(saving).accessibilityIdentifier("discardTaskCreation")
                    }
                }
            }
            Section("任务") {
                TextField("任务名称", text: $title, axis: .vertical).focused($focusedField, equals: .title).accessibilityIdentifier("remoteTaskTitle")
                TextField("说明", text: $note, axis: .vertical).focused($focusedField, equals: .note).lineLimit(3...8).accessibilityIdentifier("remoteTaskNote")
                TextField("仓库路径（可选）", text: $repo).focused($focusedField, equals: .repo).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityIdentifier("remoteTaskRepo")
                Toggle("已完成", isOn: $completed).tint(.green).accessibilityIdentifier("remoteTaskCompleted")
                Picker("优先级", selection: $priority) { Text("低").tag("low"); Text("中").tag("medium"); Text("高").tag("high") }
                Picker("列表", selection: $stageID) { ForEach(store.snapshot.stages) { Text($0.title).tag($0.id) } }
            }.disabled(saving || pending != nil)
            Section("关联终端") {
                Picker("会话", selection: $sessionID) {
                    Text("不关联").tag("")
                    ForEach(store.snapshot.sessions) { session in Text("\(store.host(session.hostID)?.name ?? "") · \(session.name)").tag(session.id) }
                }.accessibilityIdentifier("remoteTaskSession")
            }.disabled(saving || pending != nil)
            Section("检查清单") {
                ForEach($checklist) { $item in Toggle(item.title, isOn: $item.done).tint(.green) }.onDelete { checklist.remove(atOffsets: $0) }
                HStack { TextField("添加检查项", text: $newItem).focused($focusedField, equals: .checklist); Button { addItem() } label: { Image(systemName: "plus.circle.fill") }.disabled(newItem.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) }
            }.disabled(saving || pending != nil)
        }.disabled(saving).interactiveDismissDisabled(saving)
            .navigationTitle(taskID == nil ? "新建任务" : "修改任务").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) { Button(saving ? "保存中" : pending == nil ? "保存" : "重试确认") { Task { await save() } }.disabled(saving || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty).accessibilityIdentifier("saveRemoteTask") }
            }.onAppear {
                guard !loaded else { return }; loaded = true
                editDeviceID = store.macClient?.credentials.deviceID
                stageID = store.preferences.selectedStageID
                if let pending {
                    title = pending.title; note = pending.note; repo = pending.repo; stageID = pending.stageID
                    priority = pending.priority; completed = pending.completed; checklist = pending.checklist; sessionID = pending.sessionID
                }
                if let task = store.snapshot.tasks.first(where: { $0.id == taskID }) {
                    load(task)
                }
            }
            .confirmationDialog("放弃确认会清除手机记录，Mac 上可能已创建的任务会保留。请先查看任务列表，避免再次新建同一个任务。", isPresented: $discardConfirmation, titleVisibility: .visible) {
                Button("放弃确认", role: .destructive) {
                    Task {
                        do { try await store.discardPendingTaskCreation(); dismiss() }
                        catch { self.error = error.localizedDescription }
                    }
                }
            }
            .alert("载入 Mac 最新内容？", isPresented: $reloadConfirmation) {
                Button("取消", role: .cancel) {}
                Button("载入", role: .destructive) { Task { await reload() } }
            } message: { Text("这会放弃此页面尚未保存的输入。网络失败时会保留当前输入。") }
    }
    private func load(_ task: WorkTask) {
        title = task.title; note = task.note; repo = task.repo ?? ""; stageID = task.stageID; sessionID = task.sessionID ?? ""
        completed = task.completed ?? false; priority = task.priority ?? "medium"; checklist = task.checklist ?? []
        editRevision = task.editRevision; newItem = ""
    }
    private func reload() async {
        guard !saving else { return }; saving = true; defer { saving = false }
        do {
            guard editDeviceID == store.macClient?.credentials.deviceID else { throw MacError.server("连接已切换，请关闭页面后重新编辑任务。") }
            // This read-only command uses the store's connection and response-order
            // guards, and throws on failure instead of accepting an old cache.
            _ = try await store.command("mobile:task-read", input: ["taskId": .string(taskID ?? "")])
            guard let task = store.snapshot.tasks.first(where: { $0.id == taskID }) else { throw MacError.server("任务已被删除。当前输入仍保留，可复制后关闭页面。") }
            load(task); error = nil
        } catch { self.error = error.localizedDescription }
    }
    private func addItem() {
        checklist.append(TaskChecklist(title: newItem.trimmingCharacters(in: .whitespacesAndNewlines))); newItem = ""
    }
    private func save() async {
        guard !saving else { return }
        let savedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !savedTitle.isEmpty else { error = "请输入任务名称。"; return }
        focusedField = nil
        saving = true; error = nil; defer { saving = false }
        do {
            if taskID == nil {
                guard let deviceID = store.macClient?.credentials.deviceID else { throw MacError.disconnected }
                let draft = pending ?? TaskCreationDraft(deviceID: deviceID, title: savedTitle, note: note, stageID: stageID, priority: priority, repo: repo, completed: completed, checklist: checklist, sessionID: sessionID)
                try await store.createRemoteTask(draft)
                dismiss(); return
            }
            guard let id = taskID else { return }
            guard editDeviceID == store.macClient?.credentials.deviceID else { throw MacError.server("连接已切换，请关闭页面后重新编辑任务。") }
            guard store.capabilities.contains("mobile:task-edit"), let editRevision else { throw MacError.server("请先更新 Mac 手机连接服务，再修改任务。") }
            try await store.command("mobile:task-edit", input: ["taskId": .string(id), "revision": .string(editRevision), "task": ["title": .string(savedTitle), "description": .string(note), "repo": .string(repo), "completed": .bool(completed), "priority": .string(priority), "stage": .string(stageID), "sessionId": .string(sessionID), "checklist": .array(checklist.map { ["id": .string($0.id), "title": .string($0.title), "done": .bool($0.done)] })]])
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}

struct RemoteStagesView: View {
    @Environment(WorkspaceStore.self) private var store
    @State private var title = ""
    @State private var editID: String?
    @State private var deleting: BoardStage?
    @State private var editing = false
    @State private var error: String?
    @State private var moving = false
    var body: some View {
        List {
            ForEach(store.snapshot.stages) { stage in
                HStack { Text(stage.title).accessibilityIdentifier("manageStage.\(stage.id)"); Spacer(); Button("改名") { editID = stage.id; title = stage.title; editing = true }.font(.caption).accessibilityIdentifier("renameStage.\(stage.id)") }
                    .moveDisabled(stage.id == "unclassified")
                    .contextMenu {
                        if stage.id != "unclassified" {
                            Button("移到最前") { move(stage.id, before: store.snapshot.stages.first?.id) }
                            Button("移到最后") { move(stage.id, before: "unclassified") }
                        }
                    }
                    .swipeActions { if stage.id != "unclassified" { Button("删除", role: .destructive) { deleting = stage } } }
            }.onMove { indices, destination in
                guard !moving, let source = indices.first else { return }
                var list = store.snapshot.stages; let moving = list.remove(at: source)
                // Uncategorized remains the fixed final destination, including
                // when a drag lands below it. One mutation completes the move.
                let last = list.firstIndex { $0.id == "unclassified" } ?? list.count
                let targetIndex = min(destination > source ? destination - 1 : destination, last)
                move(moving.id, before: targetIndex < list.count ? list[targetIndex].id : "unclassified")
            }
            if let error { ErrorText(text: error) }
        }.navigationTitle("管理列表")
            .toolbar { EditButton().disabled(moving); Button("新建", systemImage: "plus") { title = ""; editID = nil; editing = true }.accessibilityIdentifier("newStage") }
            .alert(editID == nil ? "新建列表" : "重命名列表", isPresented: $editing) {
                TextField("名称", text: $title)
                Button("保存") { Task { do {
                    if let id = editID { try await store.command("stage:rename", input: ["stageId": .string(id), "title": .string(title), "language": .string(EloL10n.currentLanguage.desktopCode)]) }
                    else { try await store.command("stage:create", input: ["title": .string(title)]) }
                } catch { self.error = error.localizedDescription } } }
                Button("取消", role: .cancel) {}
            }
            .confirmationDialog("删除列表？其中的任务将移到未分类。", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), presenting: deleting) { stage in
                Button("删除列表", role: .destructive) { Task { do { try await store.command("stage:delete", input: ["stageId": .string(stage.id)]) } catch { self.error = error.localizedDescription } }; deleting = nil }
            }
    }
    private func move(_ id: String, before: String?) {
        guard !moving, id != "unclassified", let before, before != id else { return }
        moving = true
        Task { defer { moving = false }; do { try await store.command("stage:move", input: ["stageId": .string(id), "beforeStageId": .string(before)]) } catch { self.error = error.localizedDescription } }
    }
}
