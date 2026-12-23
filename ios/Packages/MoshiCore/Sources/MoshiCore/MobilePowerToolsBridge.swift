import Foundation

public struct MobileBotControlSnapshot: Codable, Equatable, Sendable {
    public var botsEnabled: Bool
    public var keepMacAwake: Bool
    public var resumeAfterRestart: Bool
    public var continueAfterUsageReset: Bool
    public var maxRounds: Int
    public var maxMinutes: Int
    public var maxConcurrent: Int
    public var pausedAll: Bool
    public var activeExecutionCount: Int

    public init(botsEnabled: Bool = true, keepMacAwake: Bool = true, resumeAfterRestart: Bool = true, continueAfterUsageReset: Bool = true, maxRounds: Int = 30, maxMinutes: Int = 480, maxConcurrent: Int = 3, pausedAll: Bool = false, activeExecutionCount: Int = 0) {
        self.botsEnabled = botsEnabled
        self.keepMacAwake = keepMacAwake
        self.resumeAfterRestart = resumeAfterRestart
        self.continueAfterUsageReset = continueAfterUsageReset
        self.maxRounds = maxRounds
        self.maxMinutes = maxMinutes
        self.maxConcurrent = maxConcurrent
        self.pausedAll = pausedAll
        self.activeExecutionCount = activeExecutionCount
    }
}

public struct MobileGitDefaultsSnapshot: Codable, Equatable, Sendable {
    public var showAiActions: Bool
    public var draftByDefault: Bool
    public var aiAgent: String
    public var availableAgents: [String]

    public init(showAiActions: Bool = true, draftByDefault: Bool = false, aiAgent: String = "claude", availableAgents: [String] = ["claude", "codex"]) {
        self.showAiActions = showAiActions
        self.draftByDefault = draftByDefault
        self.aiAgent = aiAgent
        self.availableAgents = availableAgents
    }
}

public struct MobileKnowledgeStatus: Codable, Equatable, Sendable {
    public let available: Bool
    public let pluginEnabled: Bool
    public let workerRunning: Bool
    public let pendingCount: Int
    public let entryCount: Int
    public let lastReportAt: String?
    public let reason: String?

    public init(available: Bool, pluginEnabled: Bool, workerRunning: Bool, pendingCount: Int = 0, entryCount: Int = 0, lastReportAt: String? = nil, reason: String? = nil) {
        self.available = available
        self.pluginEnabled = pluginEnabled
        self.workerRunning = workerRunning
        self.pendingCount = pendingCount
        self.entryCount = entryCount
        self.lastReportAt = lastReportAt
        self.reason = reason
    }
}

public struct MobileKnowledgeEntry: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let title: String
    public let kind: String
    public let summary: String
    public let body: String?
    public let status: String
    public let tags: [String]
    public let updatedAt: String?
    public let source: String?
    public let revision: Int?

    public init(id: String, title: String, kind: String = "experience", summary: String, body: String? = nil, status: String = "pending", tags: [String] = [], updatedAt: String? = nil, source: String? = nil, revision: Int? = nil) {
        self.id = id
        self.title = title
        self.kind = kind
        self.summary = summary
        self.body = body
        self.status = status
        self.tags = tags
        self.updatedAt = updatedAt
        self.source = source
        self.revision = revision
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        title = try values.decode(String.self, forKey: .title)
        kind = try values.decode(String.self, forKey: .kind)
        summary = try values.decode(String.self, forKey: .summary)
        body = try values.decodeIfPresent(String.self, forKey: .body)
        status = try values.decode(String.self, forKey: .status)
        tags = try values.decodeIfPresent([String].self, forKey: .tags) ?? []
        updatedAt = try values.decodeIfPresent(String.self, forKey: .updatedAt)
        source = try values.decodeIfPresent(String.self, forKey: .source)
        revision = try values.decodeIfPresent(Int.self, forKey: .revision)
    }
}

public struct MobileKnowledgeReviewResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let id: String
    public let status: String

    public init(ok: Bool, id: String, status: String) {
        self.ok = ok
        self.id = id
        self.status = status
    }
}

public struct MobileKnowledgeReportResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let title: String?
    public let summary: String?
    public let generatedAt: String?

    public init(ok: Bool, title: String? = nil, summary: String? = nil, generatedAt: String? = nil) {
        self.ok = ok
        self.title = title
        self.summary = summary
        self.generatedAt = generatedAt
    }
}

public struct MobilePluginStatus: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let version: String?
    public let enabled: Bool
    public let hasWorker: Bool
    public let workerState: String
    public let workerError: String?
    public let lastRestartAt: String?

    public init(id: String, name: String, version: String? = nil, enabled: Bool, hasWorker: Bool, workerState: String, workerError: String? = nil, lastRestartAt: String? = nil) {
        self.id = id
        self.name = name
        self.version = version
        self.enabled = enabled
        self.hasWorker = hasWorker
        self.workerState = workerState
        self.workerError = workerError
        self.lastRestartAt = lastRestartAt
    }
}

public struct MobilePluginsSnapshot: Codable, Equatable, Sendable {
    public let plugins: [MobilePluginStatus]

    public init(plugins: [MobilePluginStatus]) {
        self.plugins = plugins
    }
}

public struct MobilePluginActionResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let plugin: MobilePluginStatus

    public init(ok: Bool, plugin: MobilePluginStatus) {
        self.ok = ok
        self.plugin = plugin
    }
}

extension WorkspaceStore {
    public func fetchMobileBotControl() async throws -> MobileBotControlSnapshot {
        try await mobilePowerToolsCommand("mobile:bot-control-get", feature: "查看 Bot 控制设置")
    }

    public func saveMobileBotControl(keepMacAwake: Bool? = nil, resumeAfterRestart: Bool? = nil, continueAfterUsageReset: Bool? = nil, maxRounds: Int? = nil, maxMinutes: Int? = nil, maxConcurrent: Int? = nil) async throws -> MobileBotControlSnapshot {
        let input: [String: JSONValue?] = [
            "keepMacAwake": keepMacAwake.map(JSONValue.bool),
            "resumeAfterRestart": resumeAfterRestart.map(JSONValue.bool),
            "continueAfterUsageReset": continueAfterUsageReset.map(JSONValue.bool),
            "maxRounds": maxRounds.map { .number(Double($0)) },
            "maxMinutes": maxMinutes.map { .number(Double($0)) },
            "maxConcurrent": maxConcurrent.map { .number(Double($0)) },
        ]
        return try await mobilePowerToolsCommand("mobile:bot-control-save", feature: "保存 Bot 控制设置",
                                                 input: .object(input.compactMapValues { $0 }))
    }

    public func setMobileBotsPaused(_ paused: Bool) async throws -> MobileBotControlSnapshot {
        try await mobilePowerToolsCommand("mobile:bot-pause-all", feature: "暂停或恢复全部 Bot", input: ["paused": .bool(paused)])
    }

    public func fetchMobileGitDefaults() async throws -> MobileGitDefaultsSnapshot {
        try await mobilePowerToolsCommand("mobile:git-defaults-get", feature: "查看 Git 默认设置")
    }

    public func saveMobileGitDefaults(showAiActions: Bool? = nil, draftByDefault: Bool? = nil, aiAgent: String? = nil) async throws -> MobileGitDefaultsSnapshot {
        let input: [String: JSONValue?] = [
            "showAiActions": showAiActions.map(JSONValue.bool),
            "draftByDefault": draftByDefault.map(JSONValue.bool),
            "aiAgent": aiAgent.map(JSONValue.string),
        ]
        return try await mobilePowerToolsCommand("mobile:git-defaults-save", feature: "保存 Git 默认设置",
                                                 input: .object(input.compactMapValues { $0 }))
    }

    public func fetchMobileKnowledgeStatus() async throws -> MobileKnowledgeStatus {
        try await mobilePowerToolsCommand("mobile:knowledge-status", feature: "查看知识库状态")
    }

    public func fetchMobileKnowledgePending() async throws -> [MobileKnowledgeEntry] {
        let result: MobileKnowledgeEntriesResponse = try await mobilePowerToolsCommand(
            "mobile:knowledge-pending", feature: "查看待审核的知识库条目"
        )
        return result.entries
    }

    public func searchMobileKnowledge(query: String, includeDrafts: Bool = false, limit: Int = 25) async throws -> [MobileKnowledgeEntry] {
        let result: MobileKnowledgeEntriesResponse = try await mobilePowerToolsCommand(
            "mobile:knowledge-search", feature: "搜索知识库",
            input: ["query": .string(query), "includeDrafts": .bool(includeDrafts), "limit": .number(Double(limit))]
        )
        return result.entries
    }

    public func fetchMobileKnowledgeEntry(id: String) async throws -> MobileKnowledgeEntry {
        try await mobilePowerToolsCommand("mobile:knowledge-entry", feature: "查看知识库条目", input: ["id": .string(id)])
    }

    public func reviewMobileKnowledge(id: String, approve: Bool, expectedRevision: Int) async throws -> MobileKnowledgeReviewResult {
        try await mobilePowerToolsCommand("mobile:knowledge-review", feature: "审核知识库条目", input: [
            "id": .string(id), "decision": .string(approve ? "approve" : "reject"),
            "expectedRevision": .number(Double(expectedRevision)),
        ])
    }

    public func generateMobileKnowledgeReport(range: String = "1d") async throws -> MobileKnowledgeReportResult {
        let capability = "mobile:knowledge-generate-report"
        guard capabilities.contains(capability) else {
            throw MacError.server("请更新 Mac 端 ELO 以生成知识库报告。")
        }
        let connection = connectionGeneration
        let requestID = UUID().uuidString
        let input: JSONValue = ["range": .string(range)]
        let deadline = ContinuousClock.now + .seconds(1_860)
        while true {
            do {
                return try await command(capability, input: input, requestID: requestID, as: MobileKnowledgeReportResult.self)
            } catch let error as MacError where error.code == "operation_pending" && ContinuousClock.now < deadline {
                try await Task.sleep(for: .seconds(1))
                guard connectionGeneration == connection else { throw MacError.disconnected }
            }
        }
    }

    public func fetchMobilePlugins() async throws -> MobilePluginsSnapshot {
        try await mobilePowerToolsCommand("mobile:plugins-list", feature: "查看插件状态")
    }

    public func restartMobilePluginWorker(pluginID: String) async throws -> MobilePluginActionResult {
        try await mobilePowerToolsCommand("mobile:plugin-restart-worker", feature: "重启插件进程", input: ["pluginId": .string(pluginID)])
    }

    public func toggleMobilePlugin(pluginID: String, enabled: Bool) async throws -> MobilePluginActionResult {
        try await mobilePowerToolsCommand("mobile:plugin-toggle", feature: "启用或停用插件",
                                         input: ["pluginId": .string(pluginID), "enabled": .bool(enabled)])
    }

    private func mobilePowerToolsCommand<Result: Decodable & Sendable>(_ capability: String, feature: String, input: JSONValue = [:]) async throws -> Result {
        guard capabilities.contains(capability) else { throw MacError.server("请更新 Mac 端 ELO 以\(feature)。") }
        return try await command(capability, input: input, as: Result.self)
    }
}

private struct MobileKnowledgeEntriesResponse: Decodable, Sendable {
    let entries: [MobileKnowledgeEntry]
}
