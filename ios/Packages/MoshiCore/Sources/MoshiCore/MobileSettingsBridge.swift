import Foundation

public struct MobileProviderModels: Codable, Equatable, Sendable {
    public var deepseek: String
    public var openai: String
    public var custom: String

    public init(deepseek: String = "", openai: String = "", custom: String = "") {
        self.deepseek = deepseek
        self.openai = openai
        self.custom = custom
    }
}

public struct MobileAiSummarySettings: Codable, Equatable, Sendable {
    public var enabled: Bool
    public var provider: String
    public var models: MobileProviderModels

    public init(enabled: Bool = false, provider: String = "follow-default", models: MobileProviderModels = .init()) {
        self.enabled = enabled
        self.provider = provider
        self.models = models
    }
}

public struct MobileAiSummaryResolved: Codable, Equatable, Sendable {
    public let ready: Bool
    public let provider: String
    public let providerLabel: String
    public let model: String
    public let reason: String?
}

public struct MobileAvailableProviders: Codable, Equatable, Sendable {
    public let deepseek: Bool
    public let openai: Bool
    public let custom: Bool
}

public struct MobileAiSummarySnapshot: Codable, Equatable, Sendable {
    public let settings: MobileAiSummarySettings
    public let resolved: MobileAiSummaryResolved
    public let availableProviders: MobileAvailableProviders
}

public struct MobilePluginModelSettings: Codable, Equatable, Sendable {
    public var provider: String
    public var models: MobileProviderModels
    public var customBaseUrl: String?
}

public struct MobileAiSettingsSnapshot: Codable, Equatable, Sendable {
    public let aiSummary: MobileAiSummarySnapshot
    public let pluginModel: MobilePluginModelSettings
    public let claudeUsagePolling: Bool
}

public struct MobilePluginModelOption: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String?
}

public struct MobilePluginModelCatalog: Codable, Equatable, Sendable {
    public let models: [MobilePluginModelOption]
    public let status: String
    public let fetchedAt: String?
}

public struct MobileAgentDefaultEntry: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let installed: Bool
    /// Absent on older Macs and on authoritative installation results.
    public var installationPending: Bool?
    public var model: String
    public var reasoningEffort: String
    public var permissionMode: String
}

public struct MobileAgentDefaultsSnapshot: Codable, Equatable, Sendable {
    public var defaultAgent: String
    public var defaultWorktreeMode: Bool
    public var agents: [MobileAgentDefaultEntry]
    public var awaitingInstallations: Bool { agents.contains { $0.installationPending == true } }
}

public struct MobileWorktreeCleanupItem: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let hostId: String
    public let hostName: String
    public let repoPath: String
    public let repoName: String
    public let path: String
    public let branch: String
    public let isMain: Bool
    public let isOrphan: Bool
    public let activeSessionCount: Int
    public let dirtyCount: Int
    public let unpushedCount: Int
    public let sizeBytes: Int64?
    public let safeToDelete: Bool
    public let blocked: Bool?
    public let reason: String?
}

public struct MobileWorktreeCleanupScan: Codable, Equatable, Sendable {
    public let scannedAt: String
    public let worktrees: [MobileWorktreeCleanupItem]
}

public struct MobileWorktreeDeleteTarget: Codable, Equatable, Sendable {
    public let hostId: String
    public let path: String
    public let isOrphan: Bool
    public let force: Bool

    public init(hostId: String, path: String, isOrphan: Bool = false, force: Bool = false) {
        self.hostId = hostId
        self.path = path
        self.isOrphan = isOrphan
        self.force = force
    }
}

public struct MobileWorktreeDeleteFailure: Codable, Equatable, Sendable {
    public let path: String
    public let error: String
}

public struct MobileWorktreeDeleteResult: Codable, Equatable, Sendable {
    public let deleted: [String]
    public let failed: [MobileWorktreeDeleteFailure]
}

public enum MobileNotificationKind: String, Sendable {
    case approval, completed, bell
    case longCommand = "long-command"
}

public struct MobileNotificationPrefs: Codable, Equatable, Sendable {
    public var notifyApproval: Bool
    public var notifyCompleted: Bool
    public var notifyLongCommand: Bool
    public var notifyBell: Bool
    public var quietHoursEnabled: Bool
    public var quietStartMinutes: Int
    public var quietEndMinutes: Int
    public var allowApprovalsDuringQuietHours: Bool
    public var timeZone: String?

    public init(notifyApproval: Bool = true, notifyCompleted: Bool = true, notifyLongCommand: Bool = true,
                notifyBell: Bool = false, quietHoursEnabled: Bool = false, quietStartMinutes: Int = 1380,
                quietEndMinutes: Int = 480, allowApprovalsDuringQuietHours: Bool = true, timeZone: String? = nil) {
        self.notifyApproval = notifyApproval
        self.notifyCompleted = notifyCompleted
        self.notifyLongCommand = notifyLongCommand
        self.notifyBell = notifyBell
        self.quietHoursEnabled = quietHoursEnabled
        self.quietStartMinutes = quietStartMinutes
        self.quietEndMinutes = quietEndMinutes
        self.allowApprovalsDuringQuietHours = allowApprovalsDuringQuietHours
        self.timeZone = timeZone
    }

    public func isWithinQuietHours(at date: Date = .now, calendar: Calendar = .current) -> Bool {
        guard quietHoursEnabled else { return false }
        var calendar = calendar
        if let timeZone, let macTimeZone = TimeZone(identifier: timeZone) { calendar.timeZone = macTimeZone }
        let minutes = calendar.component(.hour, from: date) * 60 + calendar.component(.minute, from: date)
        if quietStartMinutes > quietEndMinutes {
            return minutes >= quietStartMinutes || minutes < quietEndMinutes
        }
        return minutes >= quietStartMinutes && minutes < quietEndMinutes
    }

    public func shouldDeliver(isApproval: Bool, isBell: Bool = false, at date: Date = .now, calendar: Calendar = .current) -> Bool {
        shouldDeliver(kind: isApproval ? .approval : isBell ? .bell : nil, at: date, calendar: calendar)
    }

    public func shouldDeliver(kind: MobileNotificationKind?, at date: Date = .now, calendar: Calendar = .current) -> Bool {
        let isQuiet = isWithinQuietHours(at: date, calendar: calendar)
        switch kind {
        case .approval: return notifyApproval && (!isQuiet || allowApprovalsDuringQuietHours)
        case .completed: return notifyCompleted && !isQuiet
        case .longCommand: return notifyLongCommand && !isQuiet
        case .bell: return notifyBell && !isQuiet
        case nil: return !isQuiet
        }
    }
}

extension WorkspaceStore {
    /// There are no Electron pushes on the phone. Deliver the first snapshot immediately, then
    /// re-read only while the Mac reports a running probe. Never trigger a second forced discovery.
    func readModelSnapshots(_ read: (Bool) async throws -> Bool) async throws {
        let generation = connectionGeneration
        for delay in [0, 500, 1500, 3000, 6000, 8000, 8000] {
            if delay > 0 { try await Task.sleep(for: .milliseconds(delay)) }
            guard !Task.isCancelled, generation == connectionGeneration else { return }
            do {
                guard try await read(delay == 0) else { return }
            } catch {
                if delay == 0 { throw error }
                return
            }
        }
    }

    public func readBotModelSnapshots(receive: ([JSONValue]) -> Void) async throws {
        try await readModelSnapshots { _ in
            let options = try await command("mobile:bot-model-options").array
            guard !Task.isCancelled else { return false }
            if !options.isEmpty { receive(options) }
            return options.contains { $0["discoveryPending"].bool }
        }
    }

    public func fetchMobileAiSettings() async throws -> MobileAiSettingsSnapshot {
        try await mobileSettingsCommand("mobile:ai-settings-get", feature: "查看 AI 设置")
    }

    public func saveMobileAiSummarySettings(_ settings: MobileAiSummarySettings) async throws -> MobileAiSettingsSnapshot {
        let result: MobileAiSettingsSnapshot = try await mobileSettingsCommand(
            "mobile:ai-summary-settings-save", feature: "保存收件箱智能摘要设置", input: encodeMobileSettingsInput(settings)
        )
        invalidateMobileActivityPreviews()
        return result
    }

    public func saveMobilePluginModel(provider: String, models: MobileProviderModels) async throws -> MobileAiSettingsSnapshot {
        let result: MobileAiSettingsSnapshot = try await mobileSettingsCommand(
            "mobile:plugin-model-save", feature: "保存插件模型设置",
            input: ["provider": .string(provider), "models": encodeMobileSettingsInput(models)]
        )
        invalidateMobileActivityPreviews()
        return result
    }

    public func fetchMobilePluginModelCatalog(provider: String, refresh: Bool = false) async throws -> MobilePluginModelCatalog {
        try await mobileSettingsCommand("mobile:plugin-model-catalog", feature: "查看插件模型列表",
                                        input: ["provider": .string(provider), "refresh": .bool(refresh)])
    }

    public func setMobileClaudeUsagePolling(_ enabled: Bool) async throws -> MobileAiSettingsSnapshot {
        try await mobileSettingsCommand("mobile:claude-usage-polling-set", feature: "更改 Claude 额度轮询设置",
                                        input: ["enabled": .bool(enabled)])
    }

    public func fetchMobileAgentDefaults() async throws -> MobileAgentDefaultsSnapshot {
        try await mobileSettingsCommand("mobile:agent-defaults-get", feature: "查看 Agent 默认设置")
    }

    public func saveMobileAgentDefaults(defaultAgent: String? = nil, defaultWorktreeMode: Bool? = nil, agentId: String? = nil,
                                        model: String? = nil, reasoningEffort: String? = nil, permissionMode: String? = nil) async throws -> MobileAgentDefaultsSnapshot {
        let input: [String: JSONValue?] = [
            "defaultAgent": defaultAgent.map(JSONValue.string), "defaultWorktreeMode": defaultWorktreeMode.map(JSONValue.bool),
            "agentId": agentId.map(JSONValue.string), "model": model.map(JSONValue.string),
            "reasoningEffort": reasoningEffort.map(JSONValue.string), "permissionMode": permissionMode.map(JSONValue.string),
        ]
        return try await mobileSettingsCommand("mobile:agent-defaults-save", feature: "保存 Agent 默认设置",
                                               input: .object(input.compactMapValues { $0 }))
    }

    public func scanMobileWorktreeCleanup(hostID: String? = nil, includeSizes: Bool = true) async throws -> MobileWorktreeCleanupScan {
        var input: [String: JSONValue] = ["includeSizes": .bool(includeSizes)]
        if let hostID { input["hostId"] = .string(hostID) }
        return try await mobileSettingsCommand("mobile:worktree-cleanup-scan", feature: "扫描工作树", input: .object(input))
    }

    public func deleteMobileWorktrees(_ targets: [MobileWorktreeDeleteTarget]) async throws -> MobileWorktreeDeleteResult {
        try await mobileSettingsCommand("mobile:worktree-cleanup-delete", feature: "清理工作树",
                                        input: ["items": encodeMobileSettingsInput(targets)])
    }

    public func fetchMobileNotificationPrefs() async throws -> MobileNotificationPrefs {
        try await mobileSettingsCommand("mobile:notification-prefs-get", feature: "查看通知设置")
    }

    public func saveMobileNotificationPrefs(_ prefs: MobileNotificationPrefs) async throws -> MobileNotificationPrefs {
        var input = prefs
        input.timeZone = nil
        return try await mobileSettingsCommand("mobile:notification-prefs-save", feature: "保存通知设置", input: encodeMobileSettingsInput(input))
    }

    private func mobileSettingsCommand<Result: Decodable & Sendable>(_ capability: String, feature: String, input: JSONValue = [:]) async throws -> Result {
        guard capabilities.contains(capability) else { throw MacError.server("请更新 Mac 端 ELO 以\(feature)。") }
        return try await command(capability, input: input, as: Result.self)
    }
}

private func encodeMobileSettingsInput(_ value: some Encodable) throws -> JSONValue {
    try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value))
}
