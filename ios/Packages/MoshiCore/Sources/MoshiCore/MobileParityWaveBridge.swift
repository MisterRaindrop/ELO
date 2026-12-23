import Foundation

public struct MobileCloudVmSummary: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let provider: String
    public let status: String
    public let worktreePath: String?

    public init(id: String, name: String, provider: String, status: String, worktreePath: String? = nil) {
        self.id = id
        self.name = name
        self.provider = provider
        self.status = status
        self.worktreePath = worktreePath
    }
}

public struct MobileRuntimeControlsSnapshot: Codable, Equatable, Sendable {
    public var autoFailoverOnUsageLimit: Bool
    public var hibernationEnabled: Bool
    public var hibernationIdleMinutes: Int
    public var cloudVmAvailable: Bool
    public var cloudVms: [MobileCloudVmSummary]

    public init(autoFailoverOnUsageLimit: Bool = false, hibernationEnabled: Bool = false, hibernationIdleMinutes: Int = 30, cloudVmAvailable: Bool = false, cloudVms: [MobileCloudVmSummary] = []) {
        self.autoFailoverOnUsageLimit = autoFailoverOnUsageLimit
        self.hibernationEnabled = hibernationEnabled
        self.hibernationIdleMinutes = hibernationIdleMinutes
        self.cloudVmAvailable = cloudVmAvailable
        self.cloudVms = cloudVms
    }
}

public struct MobileCloudVmActionResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let vmId: String
    public let status: String
    public let message: String?

    public init(ok: Bool, vmId: String, status: String, message: String? = nil) {
        self.ok = ok
        self.vmId = vmId
        self.status = status
        self.message = message
    }
}

public struct MobilePrWatchRecord: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let hostId: String
    public let repositoryPath: String
    public let prNumber: Int
    public let branch: String
    public let forge: String
    public let mode: String
    public let enabled: Bool
    public let lastStatus: String?
    public let lastCheckedAt: String?
    public let updatedAt: String?

    public init(id: String, hostId: String, repositoryPath: String, prNumber: Int, branch: String, forge: String = "github", mode: String = "notify", enabled: Bool = true, lastStatus: String? = nil, lastCheckedAt: String? = nil, updatedAt: String? = nil) {
        self.id = id
        self.hostId = hostId
        self.repositoryPath = repositoryPath
        self.prNumber = prNumber
        self.branch = branch
        self.forge = forge
        self.mode = mode
        self.enabled = enabled
        self.lastStatus = lastStatus
        self.lastCheckedAt = lastCheckedAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        hostId = try values.decode(String.self, forKey: .hostId)
        repositoryPath = try values.decode(String.self, forKey: .repositoryPath)
        // Existing watches may have been created from a PR URL without a number or branch.
        prNumber = try values.decodeIfPresent(Int.self, forKey: .prNumber) ?? 0
        branch = try values.decodeIfPresent(String.self, forKey: .branch) ?? ""
        forge = try values.decode(String.self, forKey: .forge)
        mode = try values.decode(String.self, forKey: .mode)
        enabled = try values.decode(Bool.self, forKey: .enabled)
        lastStatus = try values.decodeIfPresent(String.self, forKey: .lastStatus)
        lastCheckedAt = try values.decodeIfPresent(String.self, forKey: .lastCheckedAt)
        updatedAt = try values.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct MobilePrWatchUpsertResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let watch: MobilePrWatchRecord

    public init(ok: Bool, watch: MobilePrWatchRecord) {
        self.ok = ok
        self.watch = watch
    }
}

public struct MobilePrDistillResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let createdCount: Int
    public let titles: [String]
    public let message: String?

    public init(ok: Bool, createdCount: Int, titles: [String] = [], message: String? = nil) {
        self.ok = ok
        self.createdCount = createdCount
        self.titles = titles
        self.message = message
    }
}

extension WorkspaceStore {
    public func fetchMobileRuntimeControls() async throws -> MobileRuntimeControlsSnapshot {
        try await mobileParityCommand("mobile:runtime-controls-get", feature: "查看运行控制设置")
    }

    public func setMobileAccountFailover(_ enabled: Bool) async throws -> MobileRuntimeControlsSnapshot {
        try await mobileParityCommand("mobile:account-failover-set", feature: "设置账号自动切换",
                                      input: ["enabled": .bool(enabled)])
    }

    public func saveMobileHibernationPolicy(enabled: Bool? = nil, idleMinutes: Int? = nil) async throws -> MobileRuntimeControlsSnapshot {
        var input: [String: JSONValue] = [:]
        if let enabled { input["enabled"] = .bool(enabled) }
        if let idleMinutes { input["idleMinutes"] = .number(Double(idleMinutes)) }
        return try await mobileParityCommand("mobile:hibernation-policy-save", feature: "保存休眠策略", input: .object(input))
    }

    public func performMobileCloudVmAction(vmID: String, action: String) async throws -> MobileCloudVmActionResult {
        try await mobileParityCommand("mobile:cloud-vm-action", feature: "管理云虚拟机",
                                      input: ["vmId": .string(vmID), "action": .string(action)])
    }

    public func fetchMobilePrWatches() async throws -> [MobilePrWatchRecord] {
        let result: MobilePrWatchListResponse = try await mobileParityCommand("mobile:pr-watch-list", feature: "查看 PR 监控")
        return result.watches
    }

    public func upsertMobilePrWatch(hostID: String, repositoryPath: String, prNumber: Int, branch: String, forge: String = "github", mode: String = "notify", enabled: Bool = true) async throws -> MobilePrWatchUpsertResult {
        try await mobileParityCommand("mobile:pr-watch-upsert", feature: "保存 PR 监控", input: [
            "hostId": .string(hostID), "repositoryPath": .string(repositoryPath), "prNumber": .number(Double(prNumber)),
            "branch": .string(branch), "forge": .string(forge), "mode": .string(mode), "enabled": .bool(enabled),
        ])
    }

    public func setMobilePrWatchEnabled(id: String, enabled: Bool) async throws -> MobilePrWatchUpsertResult {
        try await mobileParityCommand("mobile:pr-watch-upsert", feature: "更新 PR 监控", input: [
            "id": .string(id), "enabled": .bool(enabled),
        ])
    }

    public func removeMobilePrWatch(id: String) async throws -> Bool {
        let result: MobilePrWatchRemoveResponse = try await mobileParityCommand(
            "mobile:pr-watch-remove", feature: "移除 PR 监控", input: ["id": .string(id)]
        )
        return result.ok
    }

    public func distillMobilePrToKnowledge(hostID: String?, repositoryPath: String, prNumber: Int, title: String? = nil, summary: String? = nil) async throws -> MobilePrDistillResult {
        var input: [String: JSONValue] = ["repositoryPath": .string(repositoryPath), "prNumber": .number(Double(prNumber))]
        if let hostID { input["hostId"] = .string(hostID) }
        if let title { input["title"] = .string(title) }
        if let summary { input["summary"] = .string(summary) }
        return try await mobileParityCommand("mobile:pr-distill", feature: "从 PR 提炼知识", input: .object(input))
    }

    private func mobileParityCommand<Result: Decodable & Sendable>(_ capability: String, feature: String, input: JSONValue = [:]) async throws -> Result {
        guard capabilities.contains(capability) else { throw MacError.server("请更新 Mac 端 ELO 以\(feature)。") }
        return try await command(capability, input: input, as: Result.self)
    }
}

private struct MobilePrWatchListResponse: Decodable, Sendable {
    let watches: [MobilePrWatchRecord]
}

private struct MobilePrWatchRemoveResponse: Decodable, Sendable {
    let ok: Bool
}
