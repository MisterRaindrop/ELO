import Foundation
import MoshiCore
import Observation

@Observable @MainActor final class DualQuotaRingModel {
    private(set) var data: DualQuotaRingData = .placeholder
    private(set) var isRefreshing = false
    private(set) var lastUpdatedAt: Date?

    @ObservationIgnored private var clientID: ObjectIdentifier?
    @ObservationIgnored private var nextRefreshAt: ContinuousClock.Instant?

    func refreshIfNeeded(store: WorkspaceStore, force: Bool = false) async {
        guard let client = updateClient(for: store), !isRefreshing, !Task.isCancelled else { return }
        if !force, let nextRefreshAt, ContinuousClock.now < nextRefreshAt { return }

        isRefreshing = true
        let snapshot = try? await store.mobileUsage(refresh: force)

        // An old request must not publish or clear a newer Mac's refresh state.
        guard clientID == ObjectIdentifier(client), updateClient(for: store) === client else { return }
        isRefreshing = false
        guard !Task.isCancelled else { return }
        nextRefreshAt = ContinuousClock.now.advanced(by: .seconds(90))
        guard let snapshot else { return }

        QuotaAlertCenter.shared.publish(snapshot, store: store)
        data = Self.project(from: snapshot)
        lastUpdatedAt = .now
    }

    private func updateClient(for store: WorkspaceStore) -> MacClient? {
        let supportsUsage = store.capabilities.contains("mobile:usage") || store.capabilities.contains("mobile:quota")
        let client = store.isRemote && supportsUsage ? store.macClient : nil
        let id = client.map(ObjectIdentifier.init)
        if clientID != id {
            clientID = id
            data = .placeholder
            isRefreshing = false
            lastUpdatedAt = nil
            nextRefreshAt = nil
        }
        return client
    }

    nonisolated static func project(from snapshot: MobileUsageSnapshot) -> DualQuotaRingData {
        let claude = Ring(snapshot[.claude], name: "Claude", position: "外环")
        let codex = Ring(snapshot[.codex], name: "Codex", position: "内环")
        return DualQuotaRingData(
            claudeFraction: claude.fraction,
            codexFraction: codex.fraction,
            claudeTitle: claude.title,
            claudePercentText: claude.percentText,
            claudeSubtitle: claude.subtitle,
            codexTitle: codex.title,
            codexPercentText: codex.percentText,
            codexSubtitle: codex.subtitle,
            isSynced: claude.fraction != nil || codex.fraction != nil
        )
    }

    private struct Ring {
        let title: String
        let fraction: Double?
        let percentText: String
        let subtitle: String

        init(_ usage: ProviderUsage?, name: String, position: String) {
            let active = usage?.accounts.first { $0.id == usage?.activeAccountId }
            var label = name
            if let plan = (usage?.plan ?? active?.plan)?.trimmingCharacters(in: .whitespacesAndNewlines), !plan.isEmpty {
                label = plan.hasPrefix(name) ? plan : "\(name) \(plan)"
            }
            title = "\(label)（\(position)）"

            // Match the widget's active-account and primary-window selection.
            let windows = (active?.windows?.isEmpty == false ? active?.windows : nil) ?? usage?.windows ?? []
            let primary = windows.first { $0.id.lowercased().contains("5h") }
                ?? windows.first {
                    let id = $0.id.lowercased()
                    return id.contains("weekly") || id == "7d" || id == "seven_day"
                }
                ?? windows.first

            // The Mac may retain cached windows when the latest provider query failed.
            guard usage?.status == .ok, let primary, primary.usedPercent.isFinite else {
                fraction = nil
                percentText = "—"
                if let message = usage?.statusMessage, !message.isEmpty {
                    subtitle = message
                } else {
                    subtitle = switch usage?.status {
                    case .unauthenticated: "未登录"
                    case .error: "同步失败"
                    default: "暂无额度数据"
                    }
                }
                return
            }

            let used = min(100, max(0, primary.usedPercent))
            fraction = used / 100
            percentText = "\(Int(used.rounded()))%"
            if let raw = primary.resetsAt,
               let reset = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(raw))
                    ?? (try? Date.ISO8601FormatStyle().parse(raw)) {
                subtitle = "\(primary.label) · \(reset.formatted(.dateTime.month().day().hour().minute())) 重置"
            } else {
                subtitle = primary.label
            }
        }
    }
}
