import SwiftUI
import MoshiCore

struct RemoteGitCommitSheet: View {
    let hostID: String
    let repository: String
    let changeCount: Int
    var onSuccess: (String) -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var message = ""
    @State private var stageAll = true
    @State private var submitting = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("提交说明") {
                    TextField("例如 feat: refine mobile diff view", text: $message, axis: .vertical)
                        .lineLimit(2...5)
                }
                Section {
                    Toggle("暂存全部更改 (\(changeCount))", isOn: $stageAll)
                        .tint(.green)
                }
                if let error {
                    Section { ErrorText(text: error) }
                }
            }
            .navigationTitle("提交变更")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(submitting ? "提交中…" : "提交") {
                        Task { await commit() }
                    }
                    .disabled(submitting || message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .fontWeight(.semibold)
                }
            }
        }
        .environment(\.moshiPalette, palette)
        .tint(palette.link)
    }

    private func commit() async {
        submitting = true
        error = nil
        defer { submitting = false }
        do {
            let result = try await RemoteGitActionsClient.commit(
                store: store,
                hostID: hostID,
                path: repository,
                message: message.trimmingCharacters(in: .whitespacesAndNewlines),
                stageAll: stageAll
            )
            Haptics.success()
            onSuccess("已提交 \(String(result.hash.prefix(7))) 到 \(result.branch)")
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

struct RemoteGitCreatePRSheet: View {
    let hostID: String
    let repository: String
    let defaultTitle: String
    var onSuccess: (String) -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var title = ""
    @State private var bodyText = ""
    @State private var baseBranch = ""
    @State private var draftOverride: Bool?
    @State private var draftDefault: Bool?

    private var draft: Bool { draftOverride ?? draftDefault ?? false }
    private var needsDraftChoice: Bool {
        store.capabilities.contains("mobile:git-defaults-get") && draftOverride == nil && draftDefault == nil
    }
    @State private var submitting = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("PR 标题与说明") {
                    TextField("标题", text: $title)
                    TextField("描述（可选）", text: $bodyText, axis: .vertical)
                        .lineLimit(3...8)
                }
                Section("目标分支与选项") {
                    TextField("Base 分支（留空默认主分支）", text: $baseBranch)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if needsDraftChoice {
                        Picker("PR 类型", selection: $draftOverride) {
                            Text("选择").tag(nil as Bool?)
                            Text("草稿").tag(true as Bool?)
                            Text("正式").tag(false as Bool?)
                        }
                        .tint(palette.ink)
                    } else {
                        Toggle("创建为 Draft PR", isOn: Binding(get: { draft }, set: { draftOverride = $0 }))
                            .tint(palette.ok)
                    }
                }
                if let error {
                    Section { ErrorText(text: error) }
                }
            }
            .navigationTitle("创建 Pull Request")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(submitting ? "创建中…" : "创建") {
                        Task { await createPR() }
                    }
                    .disabled(submitting || needsDraftChoice || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .fontWeight(.semibold)
                }
            }
            .onAppear {
                if title.isEmpty { title = defaultTitle }
            }
            .task(id: store.connectionGeneration) {
                draftOverride = nil
                draftDefault = GitDefaultsLocalCache.snapshot(for: store)?.draftByDefault
                let connection = store.connectionGeneration
                if let defaults = try? await store.fetchMobileGitDefaults(),
                   !Task.isCancelled, connection == store.connectionGeneration {
                    draftDefault = defaults.draftByDefault
                    GitDefaultsLocalCache.save(defaults, for: store)
                }
            }
        }
        .environment(\.moshiPalette, palette)
        .tint(palette.ink)
    }

    private func createPR() async {
        guard !submitting, !needsDraftChoice else { return }
        submitting = true
        error = nil
        defer { submitting = false }
        do {
            let trimmedBase = baseBranch.trimmingCharacters(in: .whitespacesAndNewlines)
            let result = try await RemoteGitActionsClient.createPR(
                store: store,
                hostID: hostID,
                path: repository,
                title: title.trimmingCharacters(in: .whitespacesAndNewlines),
                body: bodyText.trimmingCharacters(in: .whitespacesAndNewlines),
                base: trimmedBase.isEmpty ? nil : trimmedBase,
                draft: draft
            )
            UIPasteboard.general.url = result.url
            Haptics.success()
            onSuccess("PR 已创建并复制链接：\(result.title)")
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

struct RemoteGitBranchesSheet: View {
    let hostID: String
    let repository: String
    var onChanged: (String) -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var branches: [RemoteGitBranch] = []
    @State private var currentBranch = ""
    @State private var newBranchName = ""
    @State private var loading = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                Section("新建并切换分支") {
                    HStack {
                        TextField("例如 feat/mobile-review", text: $newBranchName)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        Button("创建") {
                            let name = newBranchName.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !name.isEmpty else { return }
                            Task { await checkout(name, create: true) }
                        }
                        .disabled(loading || newBranchName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                if let error {
                    Section { ErrorText(text: error) }
                }
                Section("已有分支") {
                    if loading && branches.isEmpty {
                        ProgressView()
                    }
                    ForEach(branches) { branch in
                        Button {
                            guard !branch.isCurrent else { return }
                            Task { await checkout(branch.name, create: false) }
                        } label: {
                            HStack {
                                Label(branch.name, systemImage: branch.isRemote ? "cloud" : "arrow.triangle.branch")
                                    .foregroundStyle(palette.ink)
                                Spacer()
                                if branch.isCurrent {
                                    Image(systemName: "checkmark").foregroundStyle(palette.ok)
                                }
                            }
                        }
                        .disabled(loading || branch.isCurrent)
                    }
                }
            }
            .navigationTitle("分支管理")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
            .task { await loadBranches() }
        }
        .environment(\.moshiPalette, palette)
        .tint(palette.link)
    }

    private func loadBranches() async {
        loading = true
        error = nil
        defer { loading = false }
        do {
            let result = try await RemoteGitActionsClient.fetchBranches(store: store, hostID: hostID, path: repository)
            currentBranch = result.current
            branches = result.branches
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func checkout(_ name: String, create: Bool) async {
        loading = true
        error = nil
        defer { loading = false }
        do {
            let switched = try await RemoteGitActionsClient.checkoutBranch(store: store, hostID: hostID, path: repository, branch: name, create: create)
            Haptics.success()
            onChanged(create ? "已新建并切换到 \(switched)" : "已切换到分支 \(switched)")
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
