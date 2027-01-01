import Foundation
import MoshiCore
import struct MoshiCore.Host
import Observation

enum MinimalBotTemplates {
    static let all: [MinimalBotTemplate] = [
        .init(id: "blank", label: "空白 Bot", defaultName: "", defaultResponsibility: ""),
        .init(id: "pr-review", label: "代码审查", defaultName: "代码审查 Bot",
              defaultResponsibility: "审核待我评审的 PR，列出高风险改动与缺失测试，附文件和行号。"),
        .init(id: "bug-fix", label: "Bug 调查", defaultName: "Bug 调查 Bot",
              defaultResponsibility: "在独立工作区复现缺陷报告，定位根因并提出修复方案。"),
        .init(id: "deps", label: "依赖升级", defaultName: "依赖升级 Bot",
              defaultResponsibility: "检查过时与存在安全公告的依赖包，按优先级分组提升级 PR。"),
        .init(id: "security", label: "安全检查", defaultName: "安全检查 Bot",
              defaultResponsibility: "检查近期合并改动中的泄露凭证、注入风险与不安全默认值。"),
        .init(id: "release", label: "发布巡检", defaultName: "发布巡检 Bot",
              defaultResponsibility: "列出阻塞发布的失败项，按新增、修复、变更自动起草发布说明。"),
    ]
}

struct MinimalBotModelChoice: Identifiable, Equatable, Hashable, Sendable {
    let id: String
    let brand: String
    let title: String
    let subtitle: String
    let rawBinding: JSONValue?

    fileprivate static let macDefault = Self(
        id: "default", brand: "", title: "跟随 Mac 默认", subtitle: "", rawBinding: nil
    )
    fileprivate static let fallback = MinimalAgentOption.defaults.map { agent in
        Self(id: agent.id, brand: agent.brand, title: agent.displayName, subtitle: agent.provider, rawBinding: nil)
    }

    fileprivate static func choices(from options: [JSONValue]) -> [Self] {
        // The Mac can return the same model ID for multiple providers, including "" for each provider's default.
        let byID = Dictionary(grouping: options) { $0["id"].string }
        var seen: Set<String> = [macDefault.id]
        var choices = [macDefault]
        for option in options {
            guard let model = option["id"].string, let provider = option["provider"].string, !provider.isEmpty,
                  let label = option["label"].string, !label.isEmpty else { continue }
            let needsProvider = model.isEmpty || model == macDefault.id || byID[model]?.count != 1
            let id = needsProvider ? "\(provider):\(model)" : model
            guard seen.insert(id).inserted else { continue }
            choices.append(Self(id: id, brand: provider, title: label,
                                subtitle: option["providerLabel"].string ?? provider, rawBinding: option))
        }
        choices.append(contentsOf: fallback.filter { !seen.contains($0.id) })
        return choices
    }
}

@Observable @MainActor final class NewBotFormModel {
    var selectedTemplateID = "blank"
    var name = ""
    var responsibility = ""
    var selectedModelID = "default"
    var selectedHostID = ""
    var allowAllHosts = true
    private(set) var modelChoices: [MinimalBotModelChoice] = MinimalBotModelChoice.choices(from: [])
    private(set) var isSubmitting = false
    var errorMessage: String?
    @ObservationIgnored private var operationID = UUID().uuidString.lowercased()
    @ObservationIgnored private var modelConnection: UUID?

    private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var runHostID: String? { selectedHostID.isEmpty ? nil : selectedHostID }
    private var selectedModel: MinimalBotModelChoice? { modelChoices.first { $0.id == selectedModelID } }

    var canCreate: Bool { !isSubmitting && !trimmedName.isEmpty }

    var selectedModelDisplayLabel: String {
        selectedModel?.title ?? MinimalBotModelChoice.macDefault.title
    }

    func selectedHostDisplayLabel(hosts: [Host]) -> String {
        hosts.first { $0.id == runHostID }?.name ?? "每次选择"
    }

    func reset() {
        operationID = UUID().uuidString.lowercased()
        applyTemplate("blank")
        selectedModelID = "default"
        selectedHostID = ""
        allowAllHosts = true
        modelChoices = MinimalBotModelChoice.choices(from: [])
        isSubmitting = false
    }

    func applyTemplate(_ id: String) {
        let template = MinimalBotTemplates.all.first { $0.id == id } ?? MinimalBotTemplates.all[0]
        selectedTemplateID = template.id
        name = template.defaultName
        responsibility = template.defaultResponsibility
        errorMessage = nil
    }

    func loadModelOptions(store: WorkspaceStore) async {
        let currentID = operationID
        if modelConnection != store.connectionGeneration {
            if modelConnection != nil { selectedModelID = "default" }
            modelConnection = store.connectionGeneration
            modelChoices = MinimalBotModelChoice.choices(from: [])
        }
        guard store.isRemote else { return }
        try? await store.readBotModelSnapshots { options in
            guard currentID == operationID, modelConnection == store.connectionGeneration else { return }
            modelChoices = MinimalBotModelChoice.choices(from: options)
        }
    }

    func buildRemoteDraftPayload() -> [String: JSONValue] {
        var draft: [String: JSONValue] = [
            "name": .string(trimmedName), "responsibility": .string(responsibility),
            "environment": "Mac", "avatar": "egg", "avatarKind": "symbol",
        ]
        if let runHostID {
            draft["runHostId"] = .string(runHostID)
            if !allowAllHosts { draft["hostIds"] = [.string(runHostID)] }
        } else if !allowAllHosts {
            draft["allowAllHosts"] = .bool(false)
        }
        if selectedModelID != "default" {
            let choice = selectedModel
            let binding = choice?.rawBinding
            draft["model"] = .string(binding?["model"].string ?? binding?["id"].string ?? selectedModelID)
            // The Mac's Bot draft parser only retains a model alongside its default agent.
            if let provider = binding?["provider"].string ?? choice?.brand, !provider.isEmpty {
                draft["defaultAgent"] = .string(provider)
            }
        }
        return draft
    }

    func submit(store: WorkspaceStore) async -> String? {
        guard canCreate else { return nil }
        guard allowAllHosts || runHostID != nil else {
            errorMessage = "关闭「允许访问全部主机」时请先选择一台默认主机。"
            return nil
        }
        guard !store.isRemote || store.capabilities.contains("mobile:bot-create") else {
            errorMessage = "请先更新 Mac 手机连接服务，再新建 Bot。"
            return nil
        }

        let currentID = operationID
        isSubmitting = true
        errorMessage = nil
        defer { if currentID == operationID { isSubmitting = false } }
        do {
            if !store.isRemote {
                let bot = try store.createBot(
                    name: trimmedName, symbol: "sparkles", responsibility: responsibility,
                    runHostID: runHostID, hostIDs: allowAllHosts || selectedHostID.isEmpty ? [] : [selectedHostID]
                )
                return bot.id
            }

            let result = try await store.command("mobile:bot-create", input: [
                "operationId": .string(operationID), "draft": .object(buildRemoteDraftPayload()),
            ])
            guard currentID == operationID else { return nil }
            guard let id = result["conversation"]["id"].string, !id.isEmpty else { throw MacError.invalidResponse }
            return id
        } catch {
            guard currentID == operationID else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }
}
