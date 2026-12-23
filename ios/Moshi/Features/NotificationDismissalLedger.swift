import Foundation
import MoshiCore
import UserNotifications

@MainActor
final class NotificationDismissalLedger {
    static let shared = NotificationDismissalLedger()
    var activeSessionID: String?

    private var pendingWaitingIDs: Set<String>?
    private var reconciliation: Task<Void, Never>?

    /// Suppresses foreground presentation when the referenced session is already open.
    func shouldPresentBanner(userInfo: [AnyHashable: Any]) -> Bool {
        guard let sessionID = Self.extractSessionID(from: userInfo) else { return true }
        return sessionID != activeSessionID
    }

    nonisolated static func extractSessionID(from userInfo: [AnyHashable: Any]) -> String? {
        let keys = ["sessionId", "sessionID", "session_id"]
        let details = userInfo["needsYou"] as? [AnyHashable: Any] ?? [:]
        for fields in [userInfo, details] {
            for key in keys {
                if let id = fields[key] as? String, id.contains(where: { !$0.isWhitespace }) {
                    return id
                }
            }
        }
        return nil
    }

    nonisolated static func staleNotificationIdentifiers(
        delivered: [(identifier: String, sessionID: String?)],
        waitingApprovalSessionIDs: Set<String>,
        activeSessionID: String?
    ) -> [String] {
        delivered.compactMap { identifier, sessionID in
            guard let sessionID,
                  sessionID == activeSessionID || !waitingApprovalSessionIDs.contains(sessionID) else { return nil }
            return identifier
        }
    }

    func reconcileWithSystem(sessions: [AgentSession]) async {
        pendingWaitingIDs = Set(sessions.lazy.filter { AgentActivity($0.state) == .waiting }.map(\.id))
        if let reconciliation { return await reconciliation.value }

        // Serialize badge writes too. A superseded setBadgeCount may finish
        // after a newer request has already fetched delivered notifications.
        let work = Task {
            defer { reconciliation = nil }
            let center = UNUserNotificationCenter.current()
            while pendingWaitingIDs != nil {
                let delivered = await center.deliveredNotifications()
                guard let waiting = pendingWaitingIDs else { return }
                pendingWaitingIDs = nil
                let identifiers = Self.staleNotificationIdentifiers(
                    delivered: delivered.map {
                        ($0.request.identifier, Self.extractSessionID(from: $0.request.content.userInfo))
                    },
                    waitingApprovalSessionIDs: waiting,
                    activeSessionID: activeSessionID
                )
                if !identifiers.isEmpty { center.removeDeliveredNotifications(withIdentifiers: identifiers) }
                let viewing = activeSessionID.map(waiting.contains) == true
                try? await center.setBadgeCount(waiting.count - (viewing ? 1 : 0))
            }
        }
        reconciliation = work
        await work.value
    }
}
