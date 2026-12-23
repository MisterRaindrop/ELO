import Foundation

public enum UsageProvider: String, Codable, CaseIterable, Sendable {
    case claude, codex, gemini
}

public enum ProviderUsageStatus: String, Codable, Sendable {
    case ok, unauthenticated, unavailable, error
}

public struct QuotaWindow: Decodable, Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let usedPercent: Double
    public let resetsAt: String?

    fileprivate var isValid: Bool {
        !id.isEmpty && !label.isEmpty && (0...100).contains(usedPercent) && validUsageDate(resetsAt)
    }
}

public struct UsageAccount: Decodable, Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let plan: String?
    public let authenticated: Bool
    public let isSystem: Bool?
    public let windows: [QuotaWindow]?
}

public struct CodexResetCreditsInfo: Decodable, Equatable, Sendable {
    public let availableCount: Int?
    public let supportsConsume: Bool
}

public struct ProviderUsage: Decodable, Equatable, Identifiable, Sendable {
    public var id: UsageProvider { provider }
    public let provider: UsageProvider
    public let status: ProviderUsageStatus
    public let statusMessage: String?
    public let plan: String?
    public let activeAccountId: String?
    public let updatedAt: String?
    public let windows: [QuotaWindow]
    public let rateLimitResetCredits: CodexResetCreditsInfo?
    public let accounts: [UsageAccount]

    fileprivate var isValid: Bool {
        guard validUsageDate(updatedAt), windows.allSatisfy(\.isValid),
              Set(windows.map(\.id)).count == windows.count,
              Set(accounts.map(\.id)).count == accounts.count,
              accounts.allSatisfy({ !$0.id.isEmpty && !$0.label.isEmpty && ($0.windows?.allSatisfy(\.isValid) ?? true) }),
              activeAccountId.map({ active in accounts.contains { $0.id == active } }) ?? true,
              provider == .codex || rateLimitResetCredits == nil else { return false }
        return rateLimitResetCredits?.availableCount.map { $0 >= 0 } ?? true
    }
}

public struct MobileUsageSnapshot: Decodable, Equatable, Sendable {
    public let providers: [ProviderUsage]
    public subscript(provider: UsageProvider) -> ProviderUsage? { providers.first { $0.provider == provider } }

    private enum CodingKeys: String, CodingKey { case providers }
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        providers = try fields.decode([ProviderUsage].self, forKey: .providers)
        guard providers.count == UsageProvider.allCases.count,
              Set(providers.map(\.provider)) == Set(UsageProvider.allCases),
              providers.allSatisfy(\.isValid) else { throw MacError.invalidResponse }
    }

    public static func parse(_ result: JSONValue) throws -> Self {
        try decodeMobileResult(Self.self, from: result)
    }
}

public struct MobileAccountSwitchResult: Decodable, Equatable, Sendable {
    public let ok: Bool
    public let provider: UsageProvider
    public let activeAccountId: String
    public let usage: MobileUsageSnapshot

    public static func parse(_ result: JSONValue) throws -> Self {
        let value = try decodeMobileResult(Self.self, from: result)
        guard value.ok, !value.activeAccountId.isEmpty,
              value.usage[value.provider]?.activeAccountId == value.activeAccountId else { throw MacError.invalidResponse }
        return value
    }
}

extension WorkspaceStore {
    public func mobileUsage(refresh: Bool = false) async throws -> MobileUsageSnapshot {
        let connection = connectionGeneration
        while true {
            let switchID = mobileAccountSwitchID
            _ = await mobileAccountSwitchTask?.result
            try Task.checkCancellation()
            guard connectionGeneration == connection else { throw MacError.disconnected }
            if switchID != mobileAccountSwitchID { continue }
            do {
                let value = try await command("mobile:usage", input: ["refresh": .bool(refresh)])
                if switchID == mobileAccountSwitchID { return try MobileUsageSnapshot.parse(value) }
            } catch {
                if switchID == mobileAccountSwitchID || connectionGeneration != connection { throw error }
            }
        }
    }

    public func switchMobileAccount(provider: UsageProvider, accountId: String) async throws -> MobileAccountSwitchResult {
        let switchID = UUID(), connection = connectionGeneration
        let preceding = mobileAccountSwitchTask
        mobileAccountSwitchID = switchID
        let task = Task { @MainActor in
            _ = await preceding?.result
            try Task.checkCancellation()
            guard connectionGeneration == connection else { throw MacError.disconnected }
            let value = try await command("mobile:account-switch", input: ["provider": .string(provider.rawValue), "accountId": .string(accountId)])
            let response = try MobileAccountSwitchResult.parse(value)
            guard response.provider == provider, response.activeAccountId == accountId else { throw MacError.invalidResponse }
            return response
        }
        mobileAccountSwitchTask = task
        defer {
            if mobileAccountSwitchID == switchID { mobileAccountSwitchTask = nil }
        }
        let result = await task.result
        guard connectionGeneration == connection else { throw MacError.disconnected }
        guard mobileAccountSwitchID == switchID else { throw CancellationError() }
        return try result.get()
    }
}

func mobileISODate(_ value: String) -> Date? {
    (try? Date(value, strategy: .iso8601))
        ?? (try? Date(value, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
}

private func validUsageDate(_ value: String?) -> Bool {
    value.map { mobileISODate($0) != nil } ?? true
}

func decodeMobileResult<Result: Decodable>(_ type: Result.Type, from value: JSONValue) throws -> Result {
    do { return try JSONDecoder().decode(type, from: JSONEncoder().encode(value)) }
    catch { throw MacError.invalidResponse }
}
