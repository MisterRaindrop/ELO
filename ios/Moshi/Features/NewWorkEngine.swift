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
    private let modelCache: ModelCatalogCache

    init(modelCache: ModelCatalogCache = .shared) {
        self.modelCache = modelCache
    }

    var env: WorkEnvSelection = .localDefault
    var dir: WorkDirSelection = WorkDirSelection(name: "主目录", path: "~", isGit: false, branch: nil)
    var branch: String = "main"
    var availableBranches: [String] = ["main", NewWorkFlowModel.newWorktree]
    private(set) var availableModels: [MinimalAgentOption] = MinimalAgentOption.defaults
    private(set) var isLoadingModels = false
    private var localAgentID = MinimalAgentOption.defaults[0].id
    private var cloudAgentIDByProvider: [WorkCloudProvider: String] = [:]

    var selectableModels: [MinimalAgentOption] {
        guard let provider = env.cloudProvider else {
            return availableModels.isEmpty ? MinimalAgentOption.defaults : availableModels
        }
        let agent = provider.agent
        let matches = availableModels.filter { $0.brand == agent.brand }
        return matches.isEmpty ? [agent] : matches
    }

    var selectedAgentID: String {
        get {
            guard let provider = env.cloudProvider else { return localAgentID }
            return cloudAgentIDByProvider[provider] ?? selectableModels.first?.id ?? provider.agent.id
        }
        set {
            guard selectableModels.contains(where: { $0.id == newValue }) else { return }
            userPickedModel = true
            if let provider = env.cloudProvider {
                cloudAgentIDByProvider[provider] = newValue
            } else {
                localAgentID = newValue
            }
        }
    }

    var selectedAgent: MinimalAgentOption {
        let models = selectableModels
        let id = selectedAgentID
        return models.first { $0.id == id } ?? models.first ?? MinimalAgentOption.defaults[0]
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
    var createdSession: TerminalSession?
    var cloudEnvs: [WorkEnvSelection] = []
    var cloudProjectID: String?
    var isLoadingCloudProjects = false
    var cloudProjectsError: String?

    @ObservationIgnored private var directoryTask: Task<Void, Never>?
    @ObservationIgnored private var cloudTask: Task<Void, Never>?
    @ObservationIgnored private var projectsTask: Task<Void, Never>?
    @ObservationIgnored private var modelsTask: Task<Void, Never>?
    @ObservationIgnored private var modelSourceKey: String?
    @ObservationIgnored private var userPickedModel = false
    @ObservationIgnored private var cloudVMs: [MobileCloudVmSummary] = []

    var showsBranchChip: Bool { env.cloudProvider == nil && dir.isGit }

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
        if store.isFederated {
            let available = sshHosts(in: store)
            if let id = prefill?.hostID, !id.isEmpty {
                // A prefilled worktree belongs to its original host. Never submit that path on a sibling.
                next = WorkEnvSelection(kind: .ssh, label: store.host(id)?.name ?? "所选主机离线", hostID: id)
            } else {
                let host = available.first { store.supports(command: "mobile:session-start", forHostID: $0.id) }
                    ?? available.first
                next = WorkEnvSelection(kind: .ssh, label: host?.name ?? "等待在线主机", hostID: host?.id ?? "")
            }
        } else if let local = localHost(in: store) { next.hostID = local.id }
        if !store.isFederated, let id = prefill?.hostID, !id.isEmpty, id != "local", id != next.hostID {
            let host = store.host(id)
            next = WorkEnvSelection(kind: host?.environmentKind == "cloud" ? .cloud : .ssh,
                                    label: host?.name ?? id, hostID: id)
        }
        if let prompt = prefill?.prompt, !prompt.isEmpty { draftText = prompt }
        let path = prefill?.directory?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        loadCloudEnvironments(store: store)
        selectEnvironment(next, store: store, directory: path.isEmpty ? nil : path)
        loadModels(store: store)
    }

    func loadModels(store: WorkspaceStore, refresh: Bool = false) {
        modelsTask?.cancel()
        modelsTask = nil
        let macKey = store.macClient?.credentials.pairingCacheKey ?? ""
        let sourceKey = store.isFederated ? "federated:\(env.hostID)" : macKey
        if let modelSourceKey, modelSourceKey != sourceKey {
            userPickedModel = false
            localAgentID = MinimalAgentOption.defaults[0].id
            cloudAgentIDByProvider.removeAll()
            effortsByAgent.removeAll()
            availableModels = MinimalAgentOption.defaults
        }
        modelSourceKey = sourceKey
        if store.isFederated {
            loadFederatedModels(store: store, refresh: refresh)
            return
        }
        guard store.isRemote, !macKey.isEmpty else {
            isLoadingModels = false
            applyModels(MinimalAgentOption.defaults, defaults: nil)
            return
        }

        if let cached = modelCache.cached(for: macKey) {
            applyCatalog(cached)
            let needsDefaults = store.capabilities.contains("mobile:agent-defaults-get")
            if !refresh && modelCache.isFresh(for: macKey, includeAgentDefaults: needsDefaults) {
                isLoadingModels = false
                return
            }
        } else {
            applyModels(MinimalAgentOption.defaults, defaults: nil)
        }

        let connection = store.connectionGeneration
        isLoadingModels = true
        modelsTask = Task { [weak self, modelCache] in
            defer {
                if !Task.isCancelled { self?.isLoadingModels = false }
            }
            guard !Task.isCancelled, store.connectionGeneration == connection else { return }
            _ = await modelCache.revalidate(for: macKey, store: store, refresh: refresh, includeAgentDefaults: true) { entry in
                self?.applyCatalog(entry)
                self?.isLoadingModels = false
            }
        }
    }

    private func loadFederatedModels(store: WorkspaceStore, refresh: Bool) {
        let target = env
        let connection = store.connectionGeneration
        guard target.cloudProvider == nil, !target.hostID.isEmpty,
              store.supports(command: "remote-chat:models", forHostID: target.hostID) else {
            isLoadingModels = false
            applyModels(MinimalAgentOption.defaults, defaults: nil)
            return
        }
        isLoadingModels = true
        modelsTask = Task { [weak self] in
            defer { if !Task.isCancelled { self?.isLoadingModels = false } }
            guard !Task.isCancelled, connection == store.connectionGeneration, self?.env == target else { return }
            var receivedModels = false
            try? await store.readRemoteChatModelSnapshots(targetHostID: target.hostID, refresh: refresh) { response in
                guard let self, !Task.isCancelled, connection == store.connectionGeneration, self.env == target else { return }
                let models = RemoteChatCatalog.options(from: response)
                guard !models.isEmpty else { return }
                receivedModels = true
                self.applyModels(models, defaults: nil)
                self.isLoadingModels = false
            }
            guard !receivedModels, !Task.isCancelled, connection == store.connectionGeneration, self?.env == target else { return }
            self?.applyModels(MinimalAgentOption.defaults, defaults: nil)
        }
    }

    private func applyCatalog(_ entry: ModelCatalogCache.Entry) {
        let next = MinimalComposerModelCatalog.workCLIOptions(from: entry.dailyModels, defaults: entry.agentDefaults)
        applyModels(next, defaults: entry.agentDefaults)
    }

    private func applyModels(_ next: [MinimalAgentOption], defaults: MobileAgentDefaultsSnapshot?) {
        // A different account can win the same model on a later refresh.
        func matchingID(_ id: String) -> String? {
            if next.contains(where: { $0.id == id }) { return id }
            guard let previous = availableModels.first(where: { $0.id == id }),
                  let match = next.first(where: {
                      $0.brand == previous.brand && $0.cliModel.caseInsensitiveCompare(previous.cliModel) == .orderedSame
                  }) else { return nil }
            if let saved = effortsByAgent[id] { effortsByAgent[match.id] = match.validEffort(saved) }
            return match.id
        }

        if !next.contains(where: { $0.id == localAgentID }) {
            var preferred: MinimalAgentOption?
            if !userPickedModel, let defaults, !defaults.defaultAgent.isEmpty {
                let brand = MinimalComposerModelCatalog.brandKey(for: defaults.defaultAgent)
                let candidates = next.filter { $0.brand == brand }
                let model = defaults.agents.first { MinimalComposerModelCatalog.brandKey(for: $0.id) == brand }?.model ?? ""
                preferred = MinimalComposerModelCatalog.configuredOption(for: model, in: candidates) ?? candidates.first
            }
            localAgentID = preferred?.id ?? matchingID(localAgentID) ?? next[0].id
        }
        cloudAgentIDByProvider = cloudAgentIDByProvider.compactMapValues(matchingID)
        availableModels = next

        guard !userPickedModel, let defaults else { return }
        let selected = selectedAgent
        guard effortsByAgent[selected.id] == nil,
              let agent = defaults.agents.first(where: {
                  MinimalComposerModelCatalog.brandKey(for: $0.id) == selected.brand
              }) else { return }
        let variant = selected.variants.first { $0.value == agent.model }?.key
        let level = MinimalEffortLevel(apiValue: variant ?? agent.reasoningEffort)
        if selected.supportedEfforts.contains(level) { effortsByAgent[selected.id] = level }
    }

    func localHost(in store: WorkspaceStore) -> Host? {
        guard !store.isFederated else { return nil }
        return store.host("local") ?? store.host(store.defaultChatHostID) ?? store.snapshot.hosts.first {
            $0.isLocal == nil && ($0.id == "mac" || $0.name.caseInsensitiveCompare(store.macName) == .orderedSame)
        }
    }

    func sshHosts(in store: WorkspaceStore) -> [Host] {
        if store.isFederated {
            return store.hosts.filter { $0.online && $0.uplinkHostID != nil && store.client(forHostID: $0.id) != nil }
        }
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
        let changed = env != next
        selectEnvironment(next, store: store, directory: nil)
        if store.isFederated && changed { loadModels(store: store) }
    }

    private func selectEnvironment(_ next: WorkEnvSelection, store: WorkspaceStore, directory: String?) {
        createdSession = nil
        if env != next { branch = "main" }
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
            worktree = projects.first?.worktrees.first { $0.name == "主工作区" } ?? projects.first?.worktrees.first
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
        applySelectedDirectory(selected, store: store, fromTopology: true)
    }

    func applySelectedDirectory(_ selected: WorkDirSelection, store: WorkspaceStore, fromTopology: Bool = false) {
        directoryTask?.cancel()
        errorMessage = nil
        createdSession = nil
        let target = env
        let connection = store.connectionGeneration
        let inspect = store.isRemote && target.kind != .cloud && selected.path.hasPrefix("/") && selected.path != "/" &&
            store.supports(command: "remote-git:inspect", forHostID: target.hostID)
        let preserveNewWorktree = branch == Self.newWorktree
        // A topology hint can name a deleted branch or even an ordinary folder. Until inspection
        // succeeds, a worktree started from a bookmark must use the host's HEAD.
        var initial = selected
        if inspect {
            initial.branch = nil
            if fromTopology { initial.isGit = false }
        }
        setDirectory(initial, preserveNewWorktree: preserveNewWorktree && initial.isGit)
        guard inspect || selected.isGit else { return }
        let initialChoice = branch
        directoryTask = Task { [weak self] in
            guard !Task.isCancelled, store.connectionGeneration == connection else { return }
            if inspect {
                let context = try? await ProjectScriptsClient.gitContext(store: store, hostID: target.hostID,
                                                                          directory: selected.path)
                guard let self, !Task.isCancelled, store.connectionGeneration == connection,
                      env == target, dir.path == selected.path else { return }
                var verified = selected
                let liveBranch = context?.branch.flatMap { $0.isEmpty ? nil : $0 }
                if let context {
                    verified.isGit = context.repositoryPath?.isEmpty == false || liveBranch != nil
                }
                verified.branch = context?.detached == true ? nil : liveBranch
                let userChoice = branch != initialChoice ? branch : nil
                setDirectory(verified, preserveNewWorktree: preserveNewWorktree && verified.isGit)
                if verified.isGit, let userChoice { branch = userChoice }
            }
            await self?.refreshBranches(store: store)
        }
    }

    private func setDirectory(_ selected: WorkDirSelection, preserveNewWorktree: Bool = false) {
        dir = selected
        let current = selected.branch ?? "main"
        branch = preserveNewWorktree ? Self.newWorktree : current
        availableBranches = [current, Self.newWorktree]
    }

    func refreshBranches(store: WorkspaceStore) async {
        guard store.isRemote, showsBranchChip, env.kind != .cloud,
              store.supports(command: "remote-git:branches", forHostID: env.hostID), !Task.isCancelled else { return }
        let target = env
        let directory = dir
        let connection = store.connectionGeneration
        guard let result = try? await RemoteGitActionsClient.fetchBranches(
            store: store, hostID: target.hostID, path: directory.path
        ), !Task.isCancelled, connection == store.connectionGeneration, env == target, dir == directory else { return }

        let previous = directory.branch ?? "main"
        // "main" is a display fallback. A detached checkout should still start from HEAD.
        if !result.current.isEmpty { dir.branch = result.current }
        let current = dir.branch ?? "main"
        // Preserve a choice made while the branch list was loading.
        if branch == previous { branch = current }
        var choices = [current, Self.newWorktree]
        var seen = Set(choices)
        for item in result.branches where !item.name.isEmpty && seen.insert(item.name).inserted {
            choices.append(item.name)
        }
        availableBranches = choices
    }

    static func sanitizedWorktreeTask(from prompt: String) -> String {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        return String(trimmed.prefix(14))
            .replacingOccurrences(of: #"[^\p{L}\p{N}_-]+"#, with: "-", options: .regularExpression)
            .replacingOccurrences(of: #"[-_]{2,}"#, with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "_-"))
    }

    private static func recordWorktree(
        for session: TerminalSession, result: MobileSessionStartResult, hostID: String,
        directory: WorkDirSelection, currentBranch: String, store: WorkspaceStore
    ) {
        var finalPath = result.worktree?.path ?? result.directory ?? session.directory
        if finalPath.isEmpty || finalPath == "~" { finalPath = directory.path }
        guard !finalPath.isEmpty, finalPath != "~", finalPath != "/" else { return }

        let project = store.topology.projects(for: hostID).first { project in
            project.worktrees.contains { $0.path == directory.path || $0.path == result.worktree?.repo }
        }
        let projectName: String
        if let project {
            projectName = project.name
        } else if !["", "主目录", "根目录"].contains(directory.name) {
            projectName = directory.name
        } else {
            projectName = (result.worktree?.repo as NSString?)?.lastPathComponent ?? (finalPath as NSString).lastPathComponent
        }
        let finalBranch = result.worktree?.branch ?? currentBranch
        let worktreeName = finalBranch.isEmpty ? (finalPath as NSString).lastPathComponent : finalBranch
        var links = store.preferences.manualSessionWorktrees ?? [:]
        links[session.id] = SessionWorktreeLink(
            hostID: hostID, projectName: projectName, worktreeName: worktreeName, branch: finalBranch, path: finalPath
        )
        store.preferences.manualSessionWorktrees = links
    }

    func submit(store: WorkspaceStore, images: [DailyChatImage] = []) async -> TerminalSession? {
        guard !isSubmitting, canSubmit || !images.isEmpty else { return nil }
        createdSession = nil
        if env.cloudProvider == .agy && !images.isEmpty {
            errorMessage = "AGY 云端暂不支持启动时附带图片附件。"
            return nil
        }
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
        let hostID = env.hostID
        if store.isFederated && !store.supports(command: "mobile:session-start", forHostID: hostID) {
            errorMessage = "请先选择支持新建会话的在线主机。"
            return nil
        }
        let directory = dir
        let createWorktree = showsBranchChip && branch == Self.newWorktree
        let currentBranch = showsBranchChip && !createWorktree ? branch : ""
        let agent = selectedAgent
        let resolvedEffort = agent.cliEffort(effort)
        // The mobile launch resolver has no catalog. An AGY variant already encodes its effort.
        let variant = agent.brand == "antigravity" && !resolvedEffort.isEmpty ? agent.variants[resolvedEffort] : nil
        let resolvedPermission: String = switch permission {
        case .auto: "auto"
        case .ask: "default"
        case .full: "full"
        }
        do {
            if cloud != nil { try store.requireCloudSessionStart() }
            let (session, result) = try await store.startSession(
                hostID: hostID,
                directory: cloud == nil && directory.path != "~" ? directory.path : "",
                name: "",
                agent: agent.agentCLI,
                createWorktree: createWorktree,
                worktreeTask: createWorktree ? Self.sanitizedWorktreeTask(from: trimmed) : "",
                worktreeBranch: "",
                model: variant ?? agent.cliModel,
                effort: variant == nil ? resolvedEffort : "",
                permission: cloud == nil ? resolvedPermission : "",
                prompt: trimmed,
                cloud: cloud,
                images: images
            )
            if cloud == nil, !session.id.isEmpty {
                Self.recordWorktree(for: session, result: result, hostID: hostID, directory: directory,
                                    currentBranch: currentBranch, store: store)
            }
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
                createdSession = session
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
