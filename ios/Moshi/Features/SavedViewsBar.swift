import MoshiCore
import SwiftUI

/// Horizontal quick-filter chip bar for Saved Views (#13) pinned at the top of `ServerHomeView`.
struct SavedViewsBar: View {
    @Binding var selectedViewID: String?
    @Binding var customViews: [SavedSessionView]
    let hosts: [Host]

    @Environment(\.moshiPalette) private var palette
    @State private var editingView: SavedSessionView?
    @State private var showCreator = false

    private var allViews: [SavedSessionView] {
        SavedViewsEngine.builtInViews + customViews
    }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                chipButton(title: "全部", icon: "square.grid.2x2", selected: selectedViewID == nil) {
                    MoshiHaptics.play(.selection)
                    selectedViewID = nil
                }

                ForEach(allViews) { view in
                    let active = selectedViewID == view.id
                    chipButton(title: view.name, icon: view.icon, selected: active) {
                        MoshiHaptics.play(.selection)
                        selectedViewID = active ? nil : view.id
                    }
                    .contextMenu {
                        if !view.isBuiltIn {
                            Button("编辑视图", systemImage: "pencil") {
                                editingView = view
                            }
                            Button("删除视图", systemImage: "trash", role: .destructive) {
                                customViews.removeAll { $0.id == view.id }
                                SavedViewsStore.saveCustom(customViews)
                                if selectedViewID == view.id { selectedViewID = nil }
                            }
                        }
                    }
                }

                Button {
                    MoshiHaptics.play(.selection)
                    showCreator = true
                } label: {
                    Label("新建视图", systemImage: "plus")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(palette.fill, in: Capsule())
                        .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.6))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("savedViews.add")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 4)
        }
        .sheet(isPresented: $showCreator) {
            SavedViewEditorSheet(
                initial: SavedSessionView(name: "", icon: "line.3.horizontal.decrease.circle", pinned: true),
                hosts: hosts
            ) { saved in
                customViews.append(saved)
                SavedViewsStore.saveCustom(customViews)
                selectedViewID = saved.id
            }
            .environment(\.moshiPalette, palette)
        }
        .sheet(item: $editingView) { existing in
            SavedViewEditorSheet(initial: existing, hosts: hosts) { updated in
                if let idx = customViews.firstIndex(where: { $0.id == updated.id }) {
                    customViews[idx] = updated
                    SavedViewsStore.saveCustom(customViews)
                }
            }
            .environment(\.moshiPalette, palette)
        }
    }

    private func chipButton(title: String, icon: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.caption2.weight(.semibold))
                Text(title)
                    .font(.caption.weight(.semibold))
            }
            .foregroundStyle(selected ? palette.onAccent : palette.ink)
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(selected ? palette.accent : palette.card, in: Capsule())
            .overlay(Capsule().strokeBorder(selected ? Color.clear : palette.line, lineWidth: 0.6))
        }
        .buttonStyle(.plain)
    }
}

private struct SavedViewEditorSheet: View {
    @State private var name: String
    @State private var projectKeyword: String
    @State private var selectedAgents: Set<String>
    @State private var selectedStates: Set<String>
    @State private var selectedHosts: Set<String>
    private let viewID: String
    private let hosts: [Host]
    private let onSave: (SavedSessionView) -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    private let agentOptions = ["claude", "codex", "gemini", "antigravity", "opencode"]
    private let stateOptions: [(id: String, label: String)] = [
        ("waiting", "等待确认"),
        ("working", "运行中"),
        ("idle", "空闲"),
    ]

    init(initial: SavedSessionView, hosts: [Host], onSave: @escaping (SavedSessionView) -> Void) {
        self.viewID = initial.id
        self.hosts = hosts
        self.onSave = onSave
        _name = State(initialValue: initial.name)
        _projectKeyword = State(initialValue: initial.projectKeyword)
        _selectedAgents = State(initialValue: Set(initial.agentTypes))
        _selectedStates = State(initialValue: Set(initial.states))
        _selectedHosts = State(initialValue: Set(initial.hostIDs))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("视图名称与项目筛选") {
                    TextField("例如：我的 P0 审批、Codex 后端", text: $name)
                    TextField("项目/目录关键词（留空匹配全部）", text: $projectKeyword)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)
                }
                .listRowBackground(palette.card)

                Section("状态过滤（不选表示全部）") {
                    ForEach(stateOptions, id: \.id) { option in
                        Toggle(option.label, isOn: Binding(
                            get: { selectedStates.contains(option.id) },
                            set: { if $0 { selectedStates.insert(option.id) } else { selectedStates.remove(option.id) } }
                        ))
                    }
                }
                .listRowBackground(palette.card)

                Section("Agent 类型（不选表示全部）") {
                    ForEach(agentOptions, id: \.self) { agent in
                        Toggle(agent.capitalized, isOn: Binding(
                            get: { selectedAgents.contains(agent) },
                            set: { if $0 { selectedAgents.insert(agent) } else { selectedAgents.remove(agent) } }
                        ))
                    }
                }
                .listRowBackground(palette.card)

                if !hosts.isEmpty || !selectedHosts.isEmpty {
                    Section("限定主机（不选表示全部）") {
                        ForEach(hosts) { host in
                            Toggle(host.name, isOn: Binding(
                                get: { selectedHosts.contains(host.id) },
                                set: { if $0 { selectedHosts.insert(host.id) } else { selectedHosts.remove(host.id) } }
                            ))
                        }
                        ForEach(selectedHosts.subtracting(hosts.map(\.id)).sorted(), id: \.self) { id in
                            Button("移除已不可用的主机 \(id)", systemImage: "xmark.circle") {
                                selectedHosts.remove(id)
                            }
                        }
                    }
                    .listRowBackground(palette.card)
                }
            }
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .navigationTitle("自定义保存视图")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        let view = SavedSessionView(
                            id: viewID,
                            name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                            icon: "line.3.horizontal.decrease.circle",
                            hostIDs: Array(selectedHosts).sorted(),
                            projectKeyword: projectKeyword.trimmingCharacters(in: .whitespacesAndNewlines),
                            agentTypes: Array(selectedAgents).sorted(),
                            states: Array(selectedStates).sorted(),
                            onlyUnread: false,
                            pinned: true,
                            isBuiltIn: false
                        )
                        onSave(view)
                        dismiss()
                    }
                    .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}
