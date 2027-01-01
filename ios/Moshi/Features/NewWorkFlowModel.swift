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
        var syncedTerminalKey: String?
        var selected: MinimalAgentOption? { models.first { $0.id == modelID } }

        func reset() {
            resetChat()
            images = []
        }

        func resetChat() {
            mode = .terminal
            models = []
            modelOwner = nil
            modelID = ""
            effort = .auto
            syncedTerminalKey = nil
            loading = false
        }
    }

    func supportsChat(in store: WorkspaceStore) -> Bool {
        env.cloudProvider == nil && !env.hostID.isEmpty &&
            store.supports(command: "remote-chat:create", forHostID: env.hostID)
    }

    var terminalSelectionKey: String { "\(selectedAgent.id):\(effort.rawValue)" }

    /// Chat owns its selection until the terminal choice changes or that chat model disappears.
    func syncChatSelection(_ launch: Launch) {
        guard launch.mode == .chat else { return }
        let key = terminalSelectionKey
        guard launch.selected == nil || launch.syncedTerminalKey != key else { return }
        let terminal = selectedAgent
        let preferred = launch.models.filter { $0.agentCLI == terminal.agentCLI }
        let selection = MinimalComposerModelCatalog.configuredOption(for: terminal.cliModel, in: preferred)
            ?? preferred.first { terminal.variants.values.contains($0.cliModel) }
            ?? preferred.first ?? launch.models.first
        launch.modelID = selection?.id ?? ""
        if let variant = selection?.variants.first(where: { $0.value == terminal.cliModel }) {
            launch.effort = MinimalEffortLevel(apiValue: variant.key)
        } else {
            launch.effort = selection?.validEffort(effort) ?? .auto
        }
        launch.syncedTerminalKey = key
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
            syncChatSelection(launch)
            errorMessage = options.isEmpty ? "此主机没有可用的聊天 Agent。" : nil
        }
        do {
            if store.supports(command: "remote-chat:models", forHostID: target.hostID) {
                try await store.readRemoteChatModelSnapshots(targetHostID: target.hostID, refresh: refresh) { response in
                    apply(RemoteChatCatalog.options(from: response), pending: response.discoveryPending == true)
                }
            } else {
                apply(selectableModels.filter { $0.agentCLI != "shell" })
            }
        } catch {
            guard !Task.isCancelled, generation == store.connectionGeneration, target == env, launch.mode == .chat else { return }
            errorMessage = error.localizedDescription
        }
    }

    private static func worktreeBaseRef(for branch: String?) -> String? {
        guard let trimmed = branch?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty, trimmed.caseInsensitiveCompare("HEAD") != .orderedSame,
              trimmed != "未上报" else { return nil }
        if trimmed.hasPrefix("refs/heads/") { return trimmed }
        if trimmed.hasPrefix("refs/") { return nil }
        return "refs/heads/\(trimmed)"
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
            if let baseRef = Self.worktreeBaseRef(for: dir.branch) {
                input["baseRef"] = .string(baseRef)
            }
            input["taskName"] = .string(Self.sanitizedWorktreeTask(from: prompt))
            input["branchName"] = "" // The host generates a unique branch name.
        }
        return .object(input)
    }

    func submit(store: WorkspaceStore, launch: Launch) async -> TerminalSession? {
        guard !launch.importing else { return nil }
        if launch.mode == .terminal {
            let session = await submit(store: store, images: launch.images)
            if session != nil { launch.images = [] }
            return session
        }
        guard !isSubmitting, canSubmit || !launch.images.isEmpty,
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
    static func options(from response: RemoteChatModelsResponse) -> [MinimalAgentOption] {
        response.agents.filter(\.available).flatMap { options(agent: $0) }
    }

    static func options(agent: RemoteChatAgentOption?, fallbackAgent: String = "",
                        live: RemoteChatLiveOptions? = nil, current: String? = nil) -> [MinimalAgentOption] {
        let id = agent?.id ?? fallbackAgent
        let brand = MinimalComposerModelCatalog.brandKey(for: id)
        let provider = MinimalAgentOption.defaults.first { $0.brand == brand }?.provider ?? agent?.label ?? id
        let models = live?.models?.isEmpty == false ? live?.models : agent?.models
        func option(_ model: String, label: String = "", efforts: [String]? = nil,
                    variants: [String: String] = [:]) -> MinimalAgentOption {
            let name = MinimalComposerModelCatalog.formattedModelName(rawLabel: label, modelID: model, provider: provider)
            let levels = Set((efforts ?? live?.efforts ?? Array(variants.keys)).map(MinimalEffortLevel.init(apiValue:)))
            return MinimalAgentOption(
                id: "\(id):\(model)", brand: brand, provider: provider, model: name,
                shortLabel: MinimalComposerModelCatalog.shortLabel(provider: provider, modelLabel: name),
                isClaude: brand == "claude", agentCLI: id, dailyChatModelID: nil, launchModelID: model,
                supportedEfforts: MinimalEffortLevel.allCases.filter { $0 != .auto && levels.contains($0) },
                variants: variants
            )
        }
        var options = (models ?? []).map {
            option($0.id, label: $0.label, efforts: $0.supportedEfforts, variants: $0.variants ?? [:])
        }
        if let preferred = current ?? agent?.defaultModel, current != nil || !preferred.isEmpty {
            if let match = MinimalComposerModelCatalog.configuredOption(for: preferred, in: options) {
                // An open conversation reads catalog[0] as its active model. New Work keeps host order.
                if current != nil {
                    options.removeAll { $0.id == match.id }
                    options.insert(match, at: 0)
                }
            } else {
                options.insert(option(preferred), at: 0)
            }
        }
        return options.isEmpty ? [option("")] : options
    }
}
