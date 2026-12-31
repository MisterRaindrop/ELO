import SwiftUI
import MoshiCore

struct StagePickerView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        List(store.snapshot.stages) { stage in
            Button {
                store.preferences.selectedStageID = stage.id
                dismiss()
            } label: {
                HStack { Text(stage.title).foregroundStyle(.primary); Spacer(); Text("\(store.tasks(in: stage.id).count) 项").foregroundStyle(.secondary); if store.preferences.selectedStageID == stage.id { Image(systemName: "checkmark") } }
                    .frame(minHeight: 34)
            }.accessibilityIdentifier("stage.\(stage.id)")
        }.navigationTitle("选择列表").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
                if store.isRemote { ToolbarItem(placement: .topBarLeading) { NavigationLink("管理") { RemoteStagesView() }.accessibilityIdentifier("manageStages") } }
            }
    }
}

struct FocusPickerView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    var body: some View {
        List {
            Section { Text("仅保存在这台 iPhone，可跨主机和列表选择。").font(.footnote).foregroundStyle(.secondary) }
            ForEach(store.snapshot.stages) { stage in
                let tasks = store.snapshot.tasks.filter { task in
                    task.stageID == stage.id && (search.isEmpty || "\(task.title) \(store.hostForTask(task)?.name ?? "")".localizedCaseInsensitiveContains(search))
                }
                if !tasks.isEmpty {
                    Section(stage.title) {
                        ForEach(tasks) { task in
                            Button { store.toggleFocus(task.id) } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: store.isFocused(task.id) ? "checkmark.circle.fill" : "circle").font(.title3)
                                    VStack(alignment: .leading, spacing: 5) {
                                        Text(task.title).foregroundStyle(.primary)
                                        Text("\(store.hostForTask(task)?.name ?? "未关联主机") · \(task.assistant)").font(.caption).foregroundStyle(.secondary)
                                    }
                                }.padding(.vertical, 4)
                            }.accessibilityIdentifier("focus.\(task.id)").accessibilityAddTraits(store.isFocused(task.id) ? [.isSelected] : [])
                        }
                    }
                }
            }
        }.searchable(text: $search, prompt: "搜索任务或主机")
            .navigationTitle("选择聚焦任务").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.accessibilityIdentifier("focusDone") }
                ToolbarItemGroup(placement: .bottomBar) {
                    Button("清空") { store.preferences.focusedTaskIDs = [] }
                    Spacer()
                    Text("\(store.focusedTasks.count) 个任务已聚焦").font(.footnote).foregroundStyle(.secondary)
                }
            }
    }
}

struct TaskInfoView: View {
    let taskID: String
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        Form {
            if let task = store.snapshot.tasks.first(where: { $0.id == taskID }) {
                Section { Text(task.title).font(.headline); Text(task.note).foregroundStyle(.secondary) }
                Section("连接信息") {
                    LabeledContent("主机", value: store.hostForTask(task)?.name ?? "未关联主机")
                    LabeledContent("会话", value: store.session(task.sessionID)?.name ?? "未关联会话")
                    LabeledContent("助手", value: task.assistant)
                    LabeledContent("数据来源", value: store.isFederated ? "主机投影与缓存" : store.isRemote ? store.macName : "本地预览")
                }
            }
        }.navigationTitle("任务信息").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
    }
}

struct EditTaskView: View {
    let taskID: String
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var title = ""
    @State private var error: String?
    var body: some View {
        Form {
            Section("任务名称") { TextField("任务名称", text: $title, axis: .vertical) }
            if error != nil { Section { ErrorText(text: error) } }
        }.navigationTitle("修改任务").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("保存") {
                    do { try store.renameTask(taskID, title: title); dismiss() } catch { self.error = error.localizedDescription }
                } }
            }
            .onAppear { title = store.snapshot.tasks.first { $0.id == taskID }?.title ?? "" }
    }
}
