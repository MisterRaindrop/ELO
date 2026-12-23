import MoshiCore
import SwiftUI

/// Summarizes the current long session and launches a fresh handoff session in the same directory.
struct SessionHandoffSheet: View {
    let sessionID: String
    var onOpenThread: ((String, String?) -> Void)? = nil
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var summary: ThreadSummaryResponse?
    @State private var loading = false
    @State private var launching = false
    @State private var error: String?
    @State private var targetAgent = ""
    @State private var extraInstruction = ""

    private let agentChoices: [(id: String, label: String)] = [
        ("", "保持当前 Agent"),
        ("claude", "Claude Code"),
        ("codex", "Codex"),
        ("gemini", "Gemini CLI"),
        ("antigravity", "Antigravity"),
    ]

    var body: some View {
        NavigationStack {
            Group {
                if !SessionHandoffClient.supportsHandoff(store) {
                    ContentUnavailableView(
                        "需要更新 Mac 端 ELO",
                        systemImage: "arrow.triangle.branch",
                        description: Text("升级 Mac 端 ELO 后即可一键压缩当前会话并无缝交接给新线程。")
                    )
                } else if loading && summary == nil {
                    ProgressView("正在提炼本会话摘要…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    Form {
                        if let error {
                            Section {
                                ErrorText(text: error)
                            }
                            .listRowBackground(palette.card)
                        }

                        if let summary {
                            Section("交接上下文预览") {
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack {
                                        Text(summary.sessionName)
                                            .font(.subheadline.weight(.semibold))
                                        Spacer()
                                        if !summary.branch.isEmpty {
                                            Text(summary.branch)
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(palette.secondary)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(palette.fill, in: Capsule())
                                        }
                                    }
                                    Text(summary.summary)
                                        .font(.caption)
                                        .foregroundStyle(palette.ink)
                                        .fixedSize(horizontal: false, vertical: true)
                                    if !summary.changedFiles.isEmpty {
                                        Text("涉及文件：\(summary.changedFiles.prefix(8).joined(separator: "、"))")
                                            .font(.caption2)
                                            .foregroundStyle(palette.secondary)
                                    }
                                }
                                .padding(.vertical, 4)
                            }
                            .listRowBackground(palette.card)
                        }

                        Section("交接设置") {
                            Picker("接力 Agent", selection: $targetAgent) {
                                ForEach(agentChoices, id: \.id) { choice in
                                    Text(choice.label).tag(choice.id)
                                }
                            }
                            TextField("给新线程的补充要求（可选）", text: $extraInstruction, axis: .vertical)
                                .lineLimit(2...5)
                        }
                        .listRowBackground(palette.card)

                        Section {
                            Button {
                                Task { await runHandoff() }
                            } label: {
                                HStack {
                                    Spacer()
                                    if launching {
                                        ProgressView().tint(palette.onAccent)
                                    } else {
                                        Label("压缩并开启接力会话", systemImage: "arrow.right.circle.fill")
                                            .font(.subheadline.weight(.semibold))
                                    }
                                    Spacer()
                                }
                                .foregroundStyle(palette.onAccent)
                                .padding(.vertical, 6)
                            }
                            .listRowBackground(palette.accent)
                            .disabled(launching || loading)
                        } footer: {
                            Text("会在同一目录创建干净的新会话并自动注入精简交接摘要，避免上下文过长卡顿。")
                        }
                    }
                    .scrollContentBackground(.hidden)
                    .background(palette.background)
                }
            }
            .navigationTitle("压缩交接新会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }.disabled(launching)
                }
            }
            .task { await loadSummary() }
        }
        .interactiveDismissDisabled(launching)
    }

    private func loadSummary() async {
        guard SessionHandoffClient.supportsSummary(store) else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            summary = try await SessionHandoffClient.summarizeThread(store: store, sessionID: sessionID)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func runHandoff() async {
        guard !launching else { return }
        launching = true
        error = nil
        defer { launching = false }
        do {
            let response = try await SessionHandoffClient.handoff(
                store: store,
                sessionID: sessionID,
                targetAgentType: targetAgent.isEmpty ? nil : targetAgent,
                extraInstruction: extraInstruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : extraInstruction
            )
            MoshiHaptics.play(.send)
            dismiss()
            if let onOpenThread {
                onOpenThread(response.sessionId, response.launchError)
            } else {
                MoshiDeepLinkRouter.shared.enqueueLaunchedSession(id: response.sessionId, launchError: response.launchError)
            }
        } catch {
            self.error = error.localizedDescription
            MoshiHaptics.play(.errorOrAbort)
        }
    }
}

/// Inline `#thread` picker shown above the chat composer when typing `#...`.
struct ComposerThreadLinkPopover: View {
    let query: String
    let excludingSessionID: String
    let onSelect: (TerminalSession) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        let matches = ThreadLinkHelper.matchingSessions(
            query: query,
            sessions: store.snapshot.sessions,
            excludingSessionID: excludingSessionID,
            limit: 6
        )
        if !matches.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 6) {
                    Image(systemName: "number")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(palette.link)
                    Text("引用其他会话上下文")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.top, 8)
                .padding(.bottom, 4)

                ForEach(matches) { session in
                    Button {
                        MoshiHaptics.play(.selection)
                        onSelect(session)
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "bubble.left.and.text.bubble.right")
                                .font(.caption)
                                .foregroundStyle(palette.secondary)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(session.name)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                Text(session.directory)
                                    .font(.caption2)
                                    .foregroundStyle(palette.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.head)
                            }
                            Spacer(minLength: 4)
                            if let agent = session.agentType, !agent.isEmpty {
                                Text(agent)
                                    .font(.caption2)
                                    .foregroundStyle(palette.secondary)
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .background(palette.card, in: RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(palette.line, lineWidth: 0.6))
        }
    }
}
