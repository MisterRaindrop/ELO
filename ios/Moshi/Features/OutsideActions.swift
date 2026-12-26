import ActivityKit
import Foundation
import MoshiCore
import os

/// What the user answers without opening the app: 批准 / 拒绝 on a lock-screen card
/// or in the Dynamic Island, and the buttons and reply field of a Bot notification.
/// iOS runs these in the app, in the background, so each goes straight to the Mac.
@MainActor enum OutsideActions {
    private(set) static weak var store: WorkspaceStore?
    private static var deciding: Set<ActivityApproval> = []
    private static let log = Logger(subsystem: "com.misterraindrop.moshi", category: "outside-actions")

    static func install(_ store: WorkspaceStore) {
        self.store = store
        ActivityDecisions.tokenHandler = { activityID, approve, approvalToken in
            await decide(activityID: activityID, approve: approve, approvalToken: approvalToken)
        }
    }

    /// Answers the request on a card, then shows on the card what happened.
    static func decide(activityID: String, approve: Bool, approvalToken: String? = nil) async {
        log.info("card decision \(approve ? "approve" : "deny", privacy: .public) store=\(store != nil) cards=\(Activity<MoshiActivityAttributes>.activities.count)")
        guard let store, let activity = Activity<MoshiActivityAttributes>.activities.first(where: { $0.id == activityID }) else { return }
        if !activity.attributes.macFingerprint.isEmpty,
           let connectedFingerprint = store.macClient?.credentials.fingerprint,
           connectedFingerprint != activity.attributes.macFingerprint {
            log.warning("card decision ignored: mac fingerprint mismatch")
            return
        }
        await decide(state: activity.content.state, approve: approve, expectedApprovalToken: approvalToken, store: store) { content in
            await BotActivity.update(activityID, content)
        }
    }

    static func decide(
        state initial: MoshiActivityAttributes.ContentState, approve: Bool,
        expectedApprovalToken: String? = nil, store: WorkspaceStore,
        publish: (ActivityContent<MoshiActivityAttributes.ContentState>) async -> Void
    ) async {
        var state = initial
        guard let approval = state.approval else { log.info("card has no request"); return }
        if let expectedApprovalToken, !expectedApprovalToken.isEmpty, approval.token != expectedApprovalToken {
            log.warning("card decision aborted: approval changed during unlock")
            return
        }
        guard deciding.insert(approval).inserted else { return }
        defer { deciding.remove(approval) }
        do {
            try await send(approval, approve: approve, store: store)
            MoshiHaptics.play(approve ? .buildSucceeded : .send)
            log.info("card decision sent")
            state.approval = nil
            state.status = approve
                ? EloL10n.t("Approved, continuing", zh: "已批准，继续处理")
                : EloL10n.t("Denied", zh: "已拒绝")
            state.state = approve ? "working" : "failed"
        } catch {
            MoshiHaptics.play(.errorOrAbort)
            log.error("card decision failed: \(error.localizedDescription, privacy: .public)")
            // The buttons stay, so the user can try again or open the app.
            state.status = EloL10n.t("Could not send: \(error.localizedDescription)", zh: "没有发出去：\(error.localizedDescription)")
        }
        state.updatedAt = Date().timeIntervalSince1970
        await publish(ActivityContent(state: state, staleDate: .now.addingTimeInterval(90)))
        if approval.kind == "bot" { await BotMonitor.shared.poll(store) }
    }

    /// 批准 / 拒绝 on a Bot notification.
    static func answer(executionID: String, approvalID: String, approve: Bool) async {
        guard let store else { return }
        let approval = ActivityApproval.bot(executionID: executionID, approvalID: approvalID)
        guard deciding.insert(approval).inserted else { return }
        defer { deciding.remove(approval) }
        if (try? await send(approval, approve: approve, store: store)) != nil {
            MoshiHaptics.play(approve ? .buildSucceeded : .send)
        }
        await BotMonitor.shared.poll(store)
    }

    /// 回复 on a Bot notification: the text goes to that chat as if typed there.
    static func reply(conversationID: String, text: String) async {
        guard !BiometricSecurityManager.shared.appLockEnabled, let store,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        _ = try? await store.command("mobile:bot-send", input: ["conversationId": .string(conversationID),
            "clientMessageId": .string(UUID().uuidString), "text": .string(text), "attachments": []])
        await BotMonitor.shared.poll(store)
    }

    private static func send(_ approval: ActivityApproval, approve: Bool, store: WorkspaceStore) async throws {
        let security = BiometricSecurityManager.shared
        if approve && security.requiresForegroundApproval {
            throw MacError.server(EloL10n.t("Open ELO to verify your identity and approve.", zh: "请打开 ELO，验证身份后批准。"))
        }
        let invalidApproval = MacError.server("通知中的审批请求无效。")
        switch approval.kind {
        case "bot":
            guard let executionID = approval.executionID, let approvalID = approval.approvalID else { throw invalidApproval }
            _ = try await store.command("mobile:bot-execution-action", input: ["id": .string(executionID), "action": "approval",
                "approvalId": .string(approvalID), "approve": .bool(approve)])
        case "session":
            guard let hostID = approval.hostID, let sessionID = approval.sessionID, let seq = approval.permissionSeq else { throw invalidApproval }
            _ = try await store.command("mobile:session-approval-decide", input: ["hostId": .string(hostID), "sessionId": .string(sessionID),
                "permissionSeq": .number(seq), "approve": .bool(approve)])
        default: throw invalidApproval
        }
    }
}
