import Foundation

public struct MoshiQuotaAlert: Equatable, Identifiable, Sendable {
    public enum Severity: String, Sendable {
        case warning, critical
    }

    public let provider: MoshiWidgetQuotaItem.Provider
    public let displayName: String
    public let accountLabel: String
    public let remainingPercent: Int
    public let resetLabel: String?
    public let hasAlternativeAccount: Bool
    public let canUseResetCredit: Bool
    public let severity: Severity

    public var id: String { "\(provider.rawValue):\(accountLabel)" }

    public init(provider: MoshiWidgetQuotaItem.Provider, displayName: String, accountLabel: String,
                remainingPercent: Int, resetLabel: String?, hasAlternativeAccount: Bool,
                canUseResetCredit: Bool, severity: Severity) {
        self.provider = provider
        self.displayName = displayName
        self.accountLabel = accountLabel
        self.remainingPercent = remainingPercent
        self.resetLabel = resetLabel
        self.hasAlternativeAccount = hasAlternativeAccount
        self.canUseResetCredit = canUseResetCredit
        self.severity = severity
    }
}

public enum MoshiQuotaAlertEvaluator {
    public static func evaluate(quotas: [MoshiWidgetQuotaItem], alternativeAccountProviders: Set<String>,
                                thresholdPercent: Int) -> [MoshiQuotaAlert] {
        quotas.compactMap { quota -> MoshiQuotaAlert? in
            guard let remaining = quota.remainingPercent, remaining < thresholdPercent else { return nil }
            return MoshiQuotaAlert(provider: quota.provider, displayName: quota.displayName,
                                   accountLabel: quota.accountLabel, remainingPercent: remaining,
                                   resetLabel: quota.resetLabel,
                                   hasAlternativeAccount: alternativeAccountProviders.contains(quota.provider.rawValue),
                                   canUseResetCredit: quota.canResetCredit,
                                   severity: remaining <= 5 ? .critical : .warning)
        }.sorted { $0.remainingPercent < $1.remainingPercent }
    }
}
