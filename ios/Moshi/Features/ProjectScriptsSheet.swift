import MoshiCore
import SwiftUI

/// Combines project-discovered scripts (`package.json`, `Makefile`, `.moshi/workflows`)
/// with dynamic context workflow presets (`{{branch}}`, `{{changed_files}}`, `{{last_error}}`).
struct ProjectScriptsSheet: View {
    let hostID: String
    let directory: String
    let sessionName: String
    let lastError: String
    let onRunInTerminal: (String) -> Void
    var onInsertPrompt: ((String) -> Void)? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var response: ProjectScriptsResponse?
    @State private var gitContext: ProjectScriptsClient.GitContext?
    @State private var loadingContext = true
    @State private var loading = false
    @State private var error: String?

    private var templateContext: WorkflowTemplateContext {
        WorkflowTemplateContext(
            branch: gitContext?.branch ?? "",
            directory: directory,
            changedFiles: gitContext?.changes.map(\.path) ?? [],
            lastError: lastError,
            sessionName: sessionName
        )
    }

    var body: some View {
        NavigationStack {
            List {
                if let onInsertPrompt {
                    Section("一键工程工作流（自动注入分支与变更）") {
                        ForEach(WorkflowTemplateEngine.builtInPresets) { preset in
                            Button {
                                MoshiHaptics.play(.selection)
                                let rendered = WorkflowTemplateEngine.render(preset.template, context: templateContext)
                                dismiss()
                                onInsertPrompt(rendered)
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: preset.icon)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(palette.ink)
                                        .frame(width: 28, height: 28)
                                        .background(palette.fill, in: RoundedRectangle(cornerRadius: 8))
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(preset.title)
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(palette.ink)
                                        Text(preset.subtitle)
                                            .font(.caption2)
                                            .foregroundStyle(palette.secondary)
                                    }
                                    Spacer()
                                    Image(systemName: "arrow.up.right")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(palette.faint)
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .disabled(loadingContext)
                            .listRowBackground(palette.card)
                        }
                    }
                }

                Section {
                    if !ProjectScriptsClient.isSupported(store) {
                        Text("升级 Mac 端 ELO 后可自动发现项目中的 package.json / Makefile / workflows 脚本。")
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                            .listRowBackground(palette.card)
                    } else if loading && response == nil {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("正在扫描项目脚本…")
                                .font(.caption)
                                .foregroundStyle(palette.secondary)
                        }
                        .listRowBackground(palette.card)
                    } else if let error {
                        ErrorText(text: error)
                            .listRowBackground(palette.card)
                    } else if let scripts = response?.scripts, !scripts.isEmpty {
                        ForEach(scripts) { script in
                            Button {
                                MoshiHaptics.play(.selection)
                                dismiss()
                                onRunInTerminal(ProjectScriptsClient.terminalCommand(script.command, directory: directory))
                            } label: {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(script.name)
                                            .font(.subheadline.monospaced().weight(.semibold))
                                            .foregroundStyle(palette.ink)
                                        Spacer()
                                        Text(script.source)
                                            .font(.caption2.weight(.medium))
                                            .foregroundStyle(palette.secondary)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(palette.fill, in: Capsule())
                                    }
                                    Text(script.command)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(palette.secondary)
                                        .lineLimit(2)
                                }
                                .padding(.vertical, 2)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .listRowBackground(palette.card)
                        }
                    } else {
                        Text("未在当前目录发现 package.json、Makefile 或 .moshi/workflows 脚本。")
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                            .listRowBackground(palette.card)
                    }
                } header: {
                    HStack {
                        Text("项目脚本 · 填入终端草稿")
                        if let pm = response?.packageManager, !pm.isEmpty {
                            Text("· \(pm)")
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .navigationTitle("工作流与项目脚本")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .refreshable {
                async let scripts: Void = loadScripts()
                async let context: Void = loadGitContext()
                _ = await (scripts, context)
            }
            .task { await loadScripts() }
            .task { await loadGitContext() }
        }
    }

    private func loadScripts() async {
        guard !loading, ProjectScriptsClient.isSupported(store), directory.hasPrefix("/") else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            response = try await ProjectScriptsClient.list(store: store, hostID: hostID, directory: directory)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func loadGitContext() async {
        loadingContext = true
        defer { loadingContext = false }
        guard directory.hasPrefix("/"), store.capabilities.contains("remote-git:inspect") else { return }
        gitContext = try? await ProjectScriptsClient.gitContext(store: store, hostID: hostID, directory: directory)
    }
}
