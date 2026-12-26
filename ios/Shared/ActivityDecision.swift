import AppIntents
import Foundation
import os

private let decisionLog = Logger(subsystem: "com.misterraindrop.moshi", category: "outside-actions")

/// 批准 or 拒绝 on a lock-screen card or in the Dynamic Island. The system runs it
/// in the app once the phone is unlocked; the app hands it to `ActivityDecisions`.
struct DecideActivityIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "处理 Agent 的确认"
    static let isDiscoverable = false
    /// Someone holding a locked phone must not approve a command: iOS asks for Face ID or
    /// the passcode first, and only then runs it.
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication
    @Parameter(title: "卡片") var activityID: String
    @Parameter(title: "批准") var approve: Bool
    @Parameter(title: "请求校验") var approvalToken: String?

    init() {}
    init(activityID: String, approve: Bool, approvalToken: String? = nil) {
        self.activityID = activityID
        self.approve = approve
        self.approvalToken = approvalToken
    }

    func perform() async throws -> some IntentResult {
        if let bundle = Bundle.main.bundleIdentifier {
            decisionLog.info("intent perform in \(bundle, privacy: .public)")
        }
        await ActivityDecisions.decide(activityID: activityID, approve: approve, approvalToken: approvalToken)
        return .result()
    }
}

/// Set by the app at launch; the widget extension only draws the buttons.
@MainActor enum ActivityDecisions {
    static var handler: ((String, Bool) async -> Void)?
    static var tokenHandler: ((String, Bool, String?) async -> Void)?
    static func decide(activityID: String, approve: Bool, approvalToken: String? = nil) async {
        if let tokenHandler {
            await tokenHandler(activityID, approve, approvalToken)
            return
        }
        guard let handler else {
            decisionLog.error("no handler for a card decision")
            return
        }
        await handler(activityID, approve)
    }
}
