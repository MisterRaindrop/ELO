import Foundation
import MoshiCore
import struct MoshiCore.Host
import Observation

enum NewWorkPermissionMode: String, CaseIterable, Identifiable, Hashable, Sendable {
    case auto = "自动"
    case ask = "询问"
    case full = "完全权限"

    var id: String { rawValue }
}

@Observable @MainActor final class NewWorkFlowModel {
    private static let newWorktree = "新建 Worktree"

    var env: WorkEnvSelection = .localDefault
    var dir: WorkDirSelection = WorkDirSelection(name: "主目录", path: "~", isGit: false, branch: nil)
    var branch: String = "main"
    var availableBranches: [String] = ["main", NewWorkFlowModel.newWorktree]
    private var localAgentID = MinimalAgentOption.defaults[0].id
    var selectedAgentID: String {
        get { env.cloudProvider?.agent.id ?? localAgentID }
        set { if env.cloudProvider == nil { localAgentID = newValue } }
    }
    private var effortsByAgent: [String: MinimalEffortLevel] = [:]
    var effort: MinimalEffortLevel {
        get { selectedAgent.validEffort(effortsByAgent[selectedAgentID] ?? .auto) }
        set { effortsByAgent[selectedAgentID] = selectedAgent.validEffort(newValue) }
    }
    var permission: NewWorkPermissionMode = .auto
    var draftText: String = ""
    var isSubmitting = false
    var errorMessage: String?
    var cloudEnvs: [WorkEnvSelection] = []
    var cloudProjectID: String?
    var isLoadingCloudProjects = false
    var cloudProjectsError: String?

    @ObservationIgnored private var directoryTask: Task<Void, Never>?
    @ObservationIgnored private var cloudTask: Task<Void, Never>?
    @ObservationIgnored private var projectsTask: Task<Void, Never>?
    @ObservationIgnored private var cloudVMs: [MobileCloudVmSummary] = []

    var showsBranchChip: Bool { env.cloudProvider == nil && dir.isGit }

    var selectedAgent: MinimalAgentOption {
        if let provider = env.cloudProvider { return provider.agent }
        return MinimalAgentOption.defaults.first { $0.id == selectedAgentID } ?? MinimalAgentOption.defaults[0]
    }

    var canSubmit: Bool {
        !isSubmitting && !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func selectedCloudProject(in store: WorkspaceStore) -> CloudProjectRecord? {
        guard env.cloudProvider != nil, let cloudProjectID else { return nil }
        return store.cloudProjects.first { $0.id == cloudProjectID }
    }

    func selectCloudProvider(_ provider: WorkCloudProvider, store: WorkspaceStore) {
        let hostID = localHost(in: store)?.id ?? "local"
        selectEnvironment(WorkEnvSelection(kind: .local, label: provider.label, hostID: hostID, cloudProvider: provider),
                          store: store)
    }

    func refreshCloudProjects(store: WorkspaceStore) {
        projectsTask?.cancel()
        guard store.supportsCloudSessionStart else {
            isLoadingCloudProjects = false
            return
        }
        let connection = store.connectionGeneration
        isLoadingCloudProjects = true
        cloudProjectsError = nil
        projectsTask = Task { [weak self] in
            guard !Task.isCancelled, store.connectionGeneration == connection else { return }
            do {
                try await store.refreshCloudProjects()
            } catch {
                guard !Task.isCancelled, store.connectionGeneration == connection else { return }
                self?.cloudProjectsError = error.localizedDescription
            }
            if !Task.isCancelled { self?.isLoadingCloudProjects = false }
        }
    }

    func bootstrap(store: WorkspaceStore, prefill: SessionCreationPrefill? = nil) {
        var next = WorkEnvSelection.localDefault
        if let local = localHost(in: store) { next.hostID = local.id }
        if let id = prefill?.hostID, !id.isEmpty, id != "local", id != next.hostID {
            let host = store.host(id)
            next = WorkEnvSelection(kind: host?.environmentKind == "cloud" ? .cloud : .ssh,
                                    label: host?.name ?? id, hostID: id)
        }
        if let prompt = prefill?.prompt, !prompt.isEmpty { draftText = prompt }
        let path = prefill?.directory?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        loadCloudEnvironments(store: store)
        selectEnvironment(next, store: store, directory: path.isEmpty ? nil : path)
    }

    func localHost(in store: WorkspaceStore) -> Host? {
        store.host("local") ?? store.host(store.defaultChatHostID) ?? store.snapshot.hosts.first {
            $0.isLocal == nil && ($0.id == "mac" || $0.name.caseInsensitiveCompare(store.macName) == .orderedSame)
        }
    }

    func sshHosts(in store: WorkspaceStore) -> [Host] {
        let localID = localHost(in: store)?.id
        return store.snapshot.hosts.filter { $0.id != localID && $0.isLocal != true }
    }

    private func loadCloudEnvironments(store: WorkspaceStore) {
        cloudTask?.cancel()
        cloudVMs = []
        cloudEnvs = []
        guard store.isRemote, store.capabilities.contains("mobile:runtime-controls-get") else { return }
        cloudTask = Task { [weak self] in
            guard !Task.isCancelled, let controls = try? await store.fetchMobileRuntimeControls(),
                  !Task.isCancelled, let self else { return }
            cloudVMs = controls.cloudVms
            cloudEnvs = cloudVMs.map { WorkEnvSelection(kind: .cloud, label: $0.name, hostID: $0.id) }
        }
    }

    func selectEnvironment(_ next: WorkEnvSelection, store: WorkspaceStore) {
        selectEnvironment(next, store: store, directory: nil)
    }

    private func selectEnvironment(_ next: WorkEnvSelection, store: WorkspaceStore, directory: String?) {
        env = next
        if next.cloudProvider != nil {
            directoryTask?.cancel()
            errorMessage = nil
            refreshCloudProjects(store: store)
            return
        }
        projectsTask?.cancel()
        isLoadingCloudProjects = false
        let projects = store.topology.projects(for: next.hostID).filter { !$0.isCloudProject }
        let worktree: DerivedWorktree?
        if let directory {
            worktree = projects.lazy.flatMap(\.worktrees).first { $0.path == directory }
        } else {
            worktree = projects.first?.worktrees.first
        }
        let fallback: String = switch next.kind {
        case .local: "~"
        case .ssh: "/"
        case .cloud: cloudVMs.first { $0.id == next.hostID }?.worktreePath ?? next.label
        }
        let path = directory ?? worktree?.path ?? fallback
        let name: String = switch path {
        case "~": "主目录"
        case "/": "根目录"
        default: worktree?.projectName ?? (path as NSString).lastPathComponent
        }
        let savedBranch = worktree?.branch.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hint = savedBranch.isEmpty || savedBranch == "未上报" ? nil : savedBranch
        let cloudRepo = next.kind == .cloud && worktree == nil && directory == nil
        let initialBranch = hint ?? (cloudRepo ? "main" : nil)
        let selected = WorkDirSelection(name: name, path: path, isGit: initialBranch != nil, branch: initialBranch)

        // Topology can infer "main" for an ordinary folder. Verify it before showing the chip.
        guard store.isRemote, next.kind != .cloud, path.hasPrefix("/"), path != "/",
              store.capabilities.contains("remote-git:inspect") else {
            applySelectedDirectory(selected, store: store)
            return
        }
        applySelectedDirectory(WorkDirSelection(name: name, path: path, isGit: false, branch: nil), store: store)
        let connection = store.connectionGeneration
        directoryTask = Task { [weak self] in
            guard !Task.isCancelled, store.connectionGeneration == connection else { return }
            let context = try? await ProjectScriptsClient.gitContext(store: store, hostID: next.hostID, directory: path)
            guard let self, !Task.isCancelled, store.connectionGeneration == connection,
                  env == next, dir.path == path else { return }
            var verified = selected
            if let context {
                guard let branch = context.branch, !branch.isEmpty else { return }
                verified.isGit = true
                verified.branch = branch
            }
            setDirectory(verified)
            await refreshBranches(store: store)
        }
    }

    func applySelectedDirectory(_ selected: WorkDirSelection, store: WorkspaceStore) {
        directoryTask?.cancel()
        errorMessage = nil
        setDirectory(selected)
        if selected.isGit {
            directoryTask = Task { [weak self] in
                await self?.refreshBranches(store: store)
            }
        }
    }

    private func setDirectory(_ selected: WorkDirSelection) {
        dir = selected
        branch = selected.branch ?? "main"
        availableBranches = [branch, Self.newWorktree]
    }

    func refreshBranches(store: WorkspaceStore) async {
        guard store.isRemote, showsBranchChip, env.kind != .cloud,
              store.capabilities.contains("remote-git:branches"), !Task.isCancelled else { return }
        let target = env
        let directory = dir
        guard let result = try? await RemoteGitActionsClient.fetchBranches(
            store: store, hostID: target.hostID, path: directory.path
        ), !Task.isCancelled, env == target, dir == directory else { return }

        let previous = directory.branch ?? "main"
        let current = result.current.isEmpty ? previous : result.current
        // Preserve a choice made while the branch list was loading.
        if branch == previous { branch = current }
        dir.branch = current
        var choices = [current, Self.newWorktree]
        var seen = Set(choices)
        for item in result.branches where !item.name.isEmpty && seen.insert(item.name).inserted {
            choices.append(item.name)
        }
        availableBranches = choices
    }

    func submit(store: WorkspaceStore) async -> TerminalSession? {
        guard canSubmit else { return nil }
        isSubmitting = true
        defer { isSubmitting = false }
        errorMessage = nil
        let trimmed = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        let project = selectedCloudProject(in: store)
        if env.cloudProvider != nil, cloudProjectID != nil, project == nil {
            errorMessage = "云端项目已移除，请重新选择。"
            return nil
        }
        let cloud = env.cloudProvider?.target(for: project)
        let createWorktree = showsBranchChip && branch == Self.newWorktree
        let resolvedModel = selectedAgent.cliModel
        let resolvedEffort = selectedAgent.cliEffort(effort)
        let resolvedPermission: String = switch permission {
        case .auto: "auto"
        case .ask: "default"
        case .full: "full"
        }
        do {
            if cloud != nil { try store.requireCloudSessionStart() }
            let (session, result) = try await store.startSession(
                hostID: env.hostID,
                directory: cloud == nil && dir.path != "~" ? dir.path : "",
                name: cloud == nil ? dir.name : "",
                agent: selectedAgent.agentCLI,
                createWorktree: createWorktree,
                worktreeTask: createWorktree ? String(trimmed.prefix(14)) : "",
                worktreeBranch: showsBranchChip && !createWorktree ? branch : "",
                model: resolvedModel,
                effort: resolvedEffort,
                permission: cloud == nil ? resolvedPermission : "",
                prompt: trimmed,
                cloud: cloud
            )
            // A launchError can flag an undelivered prompt even with "sent". Notices are informational.
            let message = result.launchError?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !message.isEmpty || result.launch == "failed" || result.launch == "unavailable" ||
                result.launch == "busy" || result.launch == "copy_mode" {
                let fallback: String = switch result.launch {
                case "busy": "目标终端正在忙，首条指令未发出，草稿已保留。"
                case "copy_mode": "目标终端处于复制模式，首条指令未发出，草稿已保留。"
                default: "Agent 启动失败。"
                }
                let reason = message.isEmpty ? fallback : message
                errorMessage = "会话「\(session.name)」已创建。\(reason)"
                return nil
            }
            draftText = ""
            return session
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }
    }
}
