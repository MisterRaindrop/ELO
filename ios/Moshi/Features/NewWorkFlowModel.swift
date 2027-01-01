import Foundation
import MoshiCore
import Observation

enum WorkLaunchMode: String, CaseIterable, Sendable {
    case terminal, chat
}

extension NewWorkFlowModel {
    /// Presentation-local state. Changing the chat agent never overwrites the user's
    /// terminal model selection or a saved cloud provider.
    @MainActor @Observable final class Launch {
        var mode: WorkLaunchMode = .terminal
        var images: [DailyChatImage] = []
        var importing = false
        var loading = false
        var models: [MinimalAgentOption] = []
        var modelOwner: ObjectIdentifier?
        var modelID = ""
        var effort: MinimalEffortLevel = .auto
        var selected: MinimalAgentOption? { models.first { $0.id == modelID } }

        func reset() {
            mode = .terminal
            images = []
            models = []
            modelOwner = nil
            modelID = ""
            effort = .auto
            loading = false
        }
    }

    func supportsChat(in store: WorkspaceStore) -> Bool {
        env.cloudProvider == nil && !env.hostID.isEmpty &&
            store.supports(command: "remote-chat:create", forHostID: env.hostID)
    }

    func loadChatModels(_ launch: Launch, store: WorkspaceStore, refresh: Bool) async {
        let target = env
        let generation = store.connectionGeneration
        guard launch.mode == .chat, supportsChat(in: store) else { return }
        let owner = store.client(forHostID: target.hostID).map(ObjectIdentifier.init)
        if launch.modelOwner != owner {
            launch.models = []
            launch.modelOwner = owner
        }
        launch.loading = launch.models.isEmpty
        defer { if !Task.isCancelled { launch.loading = false } }
        func apply(_ options: [MinimalAgentOption], pending: Bool = false) {
            guard !Task.isCancelled, generation == store.connectionGeneration, target == env, launch.mode == .chat else { return }
            if pending && options.isEmpty { return }
            launch.loading = false
            launch.models = options
            if launch.selected == nil {
                let preferred = options.filter { $0.agentCLI == selectedAgent.agentCLI }
                let selection = preferred.first { $0.cliModel == selectedAgent.cliModel } ?? preferred.first ?? options.first
                launch.modelID = selection?.id ?? ""
                launch.effort = selection?.validEffort(effort) ?? .auto
            }
            errorMessage = options.isEmpty ? "此主机没有可用的聊天 Agent。" : nil
        }
        do {
            if store.supports(command: "remote-chat:models", forHostID: target.hostID) {
                try await store.readRemoteChatModelSnapshots(targetHostID: target.hostID, refresh: refresh) { response in
                    let options = response.agents.filter(\.available).flatMap { RemoteChatCatalog.options(agent: $0) }
                    apply(options, pending: response.discoveryPending == true)
                }
            } else {
                apply(selectableModels.filter { ["codex", "claude", "antigravity"].contains($0.agentCLI) })
            }
        } catch {
            guard !Task.isCancelled, generation == store.connectionGeneration, target == env else { return }
            errorMessage = error.localizedDescription
        }
    }

    func remoteChatInput(images: [DailyChatImage], option: MinimalAgentOption? = nil,
                         level: MinimalEffortLevel? = nil) -> JSONValue {
        let prompt = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        let worktree = showsBranchChip && branch == "新建 Worktree"
        let agent = option ?? selectedAgent
        let permissionValue: String = switch permission {
        case .auto: "auto"
        case .ask: "default"
        case .full: "full"
        }
        var input: [String: JSONValue] = [
            "checkout": .string(worktree ? "worktree" : "current"),
            "agent": .string(agent.agentCLI), "model": .string(agent.cliModel),
            "effort": .string(agent.validEffort(level ?? effort).rawValue),
            "permission": .string(permissionValue), "prompt": .string(prompt),
            "images": .array(images.map(\.payload)), "deferDelivery": true
        ]
        if dir.path != "~" { input["directory"] = .string(dir.path) }
        if worktree {
            input["baseRef"] = dir.branch.map(JSONValue.string)
            input["taskName"] = .string(Self.sanitizedWorktreeTask(from: prompt))
            input["branchName"] = "" // The host generates a unique branch name.
        }
        return .object(input)
    }

    func submit(store: WorkspaceStore, launch: Launch) async -> TerminalSession? {
        guard launch.mode == .chat else { return await submit(store: store) }
        guard !isSubmitting, !launch.importing, canSubmit || !launch.images.isEmpty,
              let agent = launch.selected else { return nil }
        guard supportsChat(in: store) else {
            errorMessage = "所选主机当前不支持新建聊天。"
            return nil
        }
        isSubmitting = true
        createdSession = nil
        errorMessage = nil
        defer { isSubmitting = false }
        let images = launch.images
        let input = remoteChatInput(images: images, option: agent, level: launch.effort)
        do {
            let (session, result) = try await store.createRemoteChat(hostID: env.hostID, input: input)
            if let error = result.sendError, !error.isEmpty {
                // Reopen the original message in this chat, never repeat creation.
                let scope = ConversationScope(pairingKey: store.workspaceCacheKey, hostID: session.hostID, sessionID: session.id)
                DraftPersistenceHelper.shared.save(input["prompt"].string ?? "", for: .scoped(.daily, scope), images: images)
            }
            draftText = ""
            launch.images = []
            return session
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }
    }
}

enum RemoteChatCatalog {
    static func options(agent: RemoteChatAgentOption?, fallbackAgent: String = "",
                        live: RemoteChatLiveOptions? = nil, current: String? = nil) -> [MinimalAgentOption] {
        let id = agent?.id ?? fallbackAgent
        let brand = MinimalComposerModelCatalog.brandKey(for: id)
        let provider = agent?.label ?? MinimalAgentOption.defaults.first { $0.brand == brand }?.provider ?? id
        let models = live?.models?.isEmpty == false ? live?.models : agent?.models
        func option(_ model: String, label: String?, efforts: [String]?) -> MinimalAgentOption {
            let name = label ?? (model.isEmpty ? "默认" : AgentTranscript.shortModelName(model))
            let levels = Set((efforts ?? live?.efforts ?? []).map(MinimalEffortLevel.init(apiValue:)))
            return MinimalAgentOption(
                id: "\(id):\(model)", brand: brand, provider: provider, model: name,
                shortLabel: MinimalComposerModelCatalog.shortLabel(provider: provider, modelLabel: name),
                isClaude: brand == "claude", agentCLI: id, dailyChatModelID: nil, launchModelID: model,
                supportedEfforts: MinimalEffortLevel.allCases.filter { $0 != .auto && levels.contains($0) }
            )
        }
        var options = (models ?? []).map { option($0.id, label: $0.label, efforts: $0.supportedEfforts) }
        if let preferred = current ?? agent?.defaultModel {
            if let index = options.firstIndex(where: { $0.cliModel == preferred }) {
                let selected = options.remove(at: index)
                options.insert(selected, at: 0)
            } else {
                options.insert(option(preferred, label: nil, efforts: nil), at: 0)
            }
        }
        return options.isEmpty ? [option("", label: nil, efforts: nil)] : options
    }
}
