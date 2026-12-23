import SwiftUI
import MoshiCore

struct DailyChatPromoteSheet: View {
    let chatID: String
    let preferredAgent: String?
    let chats: DailyChatStore
    let complete: (DailyChatTarget, String?) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var host = ""
    @State private var directories: [String: String] = [:]
    @State private var worktree = false
    @State private var mode = "workspace-chat"
    @State private var agent = "codex"
    @State private var permission = "read-only"
    @State private var agents: [PromotionAgent] = []
    @State private var review: Review?
    @State private var handoff = ""
    @State private var files: Set<String> = []
    @State private var busy = false
    @State private var error: String?
    @State private var attempt: UUID?
    @State private var submitted: JSONValue?

    private struct PromotionAgent: Codable, Identifiable {
        let id: String
        let label: String
        let permissions: [String]
        let supportsWorkspaceChat: Bool
    }

    private struct Review: Codable {
        struct File: Codable, Identifiable {
            let relativePath: String
            let sizeBytes: Int
            var id: String { relativePath }
        }
        let handoffText: String
        let truncated: Bool
        let scratchFiles: [File]
        let canCopyScratchFiles: Bool
    }

    private var availableAgents: [PromotionAgent] {
        agents.filter { mode == "terminal" || $0.supportsWorkspaceChat }
    }
    private var directory: String { directories[host, default: ""].trimmingCharacters(in: .whitespacesAndNewlines) }
    private var maxHandoff: Int { mode == "terminal" ? 12_000 : 16_000 }
    private var permissions: [String] { availableAgents.first { $0.id == agent }?.permissions ?? ["default"] }
    private var projects: [DerivedProject] {
        store.topology.projects(for: host)
    }

    var body: some View {
        NavigationStack {
            Form {
                if let review { reviewFields(review) }
                else { targetFields }
                if let error { ErrorText(text: error) }
                if busy { ProgressView(review == nil ? "正在生成预览…" : "正在转入…") }
            }
            .navigationTitle("转入工作区").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(review == nil ? "取消" : "返回") {
                        if review == nil { dismiss() }
                        else { review = nil; error = nil }
                    }.disabled(busy || submitted != nil)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if review == nil {
                        Button("预览") { Task { await loadPreview() } }
                            .disabled(busy || host.isEmpty || !directory.hasPrefix("/") || availableAgents.isEmpty)
                    } else {
                        Button(submitted == nil ? "确认转入" : "查询转入结果") { Task { await execute() } }
                            .disabled(busy || handoff.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || handoff.utf16.count > maxHandoff)
                    }
                }
            }
        }
        .interactiveDismissDisabled(busy)
        .task {
            if host.isEmpty { host = store.defaultChatHostID ?? store.snapshot.hosts.first(where: \.online)?.id ?? store.snapshot.hosts.first?.id ?? "" }
            await loadAgents()
        }
    }

    private var targetFields: some View {
        Section("目标会话") {
            Picker("主机", selection: $host) {
                if host.isEmpty { Text("选择主机").tag("") }
                ForEach(store.snapshot.hosts) { Text($0.name).tag($0.id) }
            }
            TextField("项目目录的绝对路径", text: Binding(
                get: { directories[host, default: ""] }, set: { directories[host] = $0 }
            )).textInputAutocapitalization(.never).autocorrectionDisabled()
            if !projects.isEmpty {
                Menu("选择已识别的目录", systemImage: "folder") {
                    ForEach(projects) { project in
                        Section(project.name) {
                            ForEach(project.worktrees) { item in
                                Button(item.path) { directories[host] = item.path }
                            }
                        }
                    }
                }
            }
            Picker("打开方式", selection: $mode) {
                Text("工作区聊天").tag("workspace-chat")
                Text("终端").tag("terminal")
            }.onChange(of: mode) { _, _ in matchAgent() }
            if agents.isEmpty {
                Button("重新读取 Agent 列表") { Task { await loadAgents() } }
            } else {
                Picker("Agent", selection: $agent) {
                    ForEach(availableAgents) { Text($0.label).tag($0.id) }
                }.onChange(of: agent) { _, _ in defaultPermission() }
                Picker("权限", selection: $permission) {
                    ForEach(permissions, id: \.self) { value in
                        Text(["default": "Agent 默认", "read-only": "只读", "auto": "自动批准", "full": "完整权限"][value] ?? value)
                            .tag(value)
                    }
                }
            }
            Toggle("创建 Git Worktree", isOn: $worktree)
                .tint(.green)
        }.disabled(busy)
    }

    @ViewBuilder private func reviewFields(_ review: Review) -> some View {
        Section {
            LabeledContent("目标", value: "\(store.snapshot.hosts.first { $0.id == host }?.name ?? host) · \(agent)")
            Text(directory).font(.caption).textSelection(.enabled)
        }
        Section("交接内容") {
            if review.truncated { Text("自动生成的交接内容已截断，请确认保留的信息。").font(.caption).foregroundStyle(.orange) }
            TextEditor(text: $handoff).font(.body).frame(minHeight: 180).disabled(busy || submitted != nil)
            Text("\(handoff.utf16.count) / \(maxHandoff)").font(.caption).foregroundStyle(.secondary)
        }
        if review.canCopyScratchFiles && !review.scratchFiles.isEmpty {
            Section("复制临时文件") {
                ForEach(review.scratchFiles, content: fileToggle)
            }
        }
        if submitted != nil && !busy { Button("关闭") { dismiss() } }
    }

    private func fileToggle(_ file: Review.File) -> some View {
        let size = file.sizeBytes.formatted(.byteCount(style: .file))
        let selected = Binding<Bool>(
            get: { files.contains(file.id) },
            set: { value in
                if value { files.insert(file.id) }
                else { files.remove(file.id) }
            }
        )
        return Toggle(isOn: selected) {
            VStack(alignment: .leading) {
                Text(file.relativePath).lineLimit(2)
                Text(size).font(.caption2).foregroundStyle(.secondary)
            }
        }.tint(.green).disabled(busy || submitted != nil || (files.count >= 50 && !files.contains(file.id)))
    }

    private var target: [String: JSONValue] {
        ["chatId": .string(chatID), "hostId": .string(host), "directory": .string(directory),
         "createWorktree": .bool(worktree), "targetMode": .string(mode), "targetAgent": .string(agent)]
    }

    private struct PromotionAgentsResponse: Decodable, Sendable {
        let promotionAgents: [PromotionAgent]
    }

    private struct PromoteExecuteResponse: Decodable, Sendable {
        let target: DailyChatTarget
        let summaryVersion: Int?
        let chat: DailyChatSummary?
        let handoffSent: Bool?
        let sendError: String?
    }

    private func loadAgents() async {
        guard !busy, agents.isEmpty else { return }
        busy = true; error = nil
        defer { busy = false }
        do {
            let result = try await store.command("daily-chat:models", as: PromotionAgentsResponse.self)
            agents = result.promotionAgents
            if let preferredAgent, availableAgents.contains(where: { $0.id == preferredAgent }) { agent = preferredAgent }
            matchAgent()
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }

    private func matchAgent() {
        if !availableAgents.contains(where: { $0.id == agent }) { agent = availableAgents.first?.id ?? "codex" }
        defaultPermission()
    }

    private func defaultPermission() { permission = permissions.contains("read-only") ? "read-only" : "default" }

    private func loadPreview() async {
        guard !busy else { return }
        busy = true; error = nil
        defer { busy = false }
        do {
            let next = try await store.command("daily-chat:promote-preview", input: .object(target), as: Review.self)
            handoff = next.handoffText
            files = []
            review = next
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }

    private func execute() async {
        guard !busy else { return }
        var fields = target
        fields["handoffText"] = .string(handoff)
        fields["targetPermission"] = .string(permission)
        fields["copyScratchFiles"] = .array(files.sorted().map(JSONValue.string))
        let input = submitted ?? .object(fields)
        let operation = attempt ?? UUID()
        attempt = operation
        submitted = input
        busy = true; error = nil
        defer { busy = false }
        do {
            let result = try await store.command("daily-chat:promote-execute", input: input, requestID: operation.uuidString, as: PromoteExecuteResponse.self)
            let target = result.target
            if let version = result.summaryVersion, let chat = result.chat {
                chats.apply(chat, summaryVersion: version, store: store)
            }
            if target.kind == "terminal-session", store.session(target.targetId) == nil { await store.refreshRemote() }
            let warning = result.handoffSent == true ? nil : "目标会话已创建。\(result.sendError ?? "交接消息发送失败。")"
            dismiss()
            complete(target, warning)
        } catch {
            // A dropped connection may have lost only the response. Reuse the same bridge operation when checking its outcome.
            self.error = error.localizedDescription
            if case MacError.server(let description) = error, !description.contains("相同操作编号") {
                submitted = nil
                attempt = nil
            }
        }
    }
}
