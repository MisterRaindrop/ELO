import SwiftUI

/// Compact low-quota warning banner shown on Home or Session top strip
/// when Claude / Codex / Gemini remaining quota falls below the threshold.
struct QuotaAlertBanner: View {
    let alerts: [MoshiQuotaAlert]
    var onOpenUsage: () -> Void
    var onDismiss: () -> Void
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        if let first = alerts.first {
            let tint = first.severity == .critical ? palette.bad : palette.need
            let bg = first.severity == .critical ? palette.badBackground : palette.needBackground
            let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)

            HStack(spacing: 10) {
                MoshiAgentBrandIcon(agentType: first.provider.rawValue, size: 16)
                    .frame(width: 28, height: 28)
                    .background(tint.opacity(0.14), in: .rect(cornerRadius: 8))

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 5) {
                        Text("\(first.displayName) 仅剩 \(first.remainingPercent)%")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(tint)
                        if alerts.count > 1 {
                            Text("+\(alerts.count - 1)")
                                .font(.caption2.weight(.semibold))
                                .monospacedDigit()
                                .foregroundStyle(palette.secondary)
                        }
                    }
                    Text(subtitle(for: first))
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Button(actionTitle(for: first), action: onOpenUsage)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.onAccent)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(palette.accent, in: Capsule())
                    .buttonStyle(.plain)

                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("忽略额度提醒")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(bg, in: shape)
            .overlay(shape.strokeBorder(tint.opacity(0.28), lineWidth: 0.75))
        }
    }

    private func subtitle(for alert: MoshiQuotaAlert) -> String {
        var parts: [String] = []
        if !alert.accountLabel.isEmpty { parts.append(alert.accountLabel) }
        if let reset = alert.resetLabel, !reset.isEmpty { parts.append("重置 \(reset)") }
        return parts.isEmpty ? "可切换账号或查看用量" : parts.joined(separator: " · ")
    }

    private func actionTitle(for alert: MoshiQuotaAlert) -> String {
        if alert.canUseResetCredit { return "Reset" }
        if alert.hasAlternativeAccount { return "切号" }
        return "查看"
    }
}
